import { Router, type Request } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { one, many, insert, update, run, parseJson } from '../db.js';
import { targetOf } from '../services/workflowTarget.js';
import { requireProject, projectRole, publicUser, type AuthedRequest } from '../auth.js';
import * as codeMap from '../services/codeMap.js';
import * as gitops from '../services/gitops.js';
import * as memoryService from '../services/memory.js';
import * as docs from '../services/docs.js';
import * as repoContext from '../services/repoContext.js';
import * as mcp from '../services/mcp.js';
import * as learning from '../services/learning.js';
import * as dashboard from '../services/dashboard.js';
import { seedBuiltinWorkflows, defaultWorkflowFor } from '../services/workflowSeeds.js';
import * as scheduler from '../services/scheduler.js';
import * as runner from '../services/runner.js';
import { repoPublic, setRepoRole } from '../services/repos.js';
import * as modelLadder from '../services/modelLadder.js';
import { projectVideoSettings } from '../services/media/settings.js';
import { saveVideoSettings } from '../services/media/videoSettings.js';
import { projectDir } from '../env.js';
import { HttpError, nowIso, errorMessage } from '../util.js';
import {
  enumOf,
  id as idSchema,
  optionalId,
  patchId,
  parseBody,
  parseParams,
  parseQuery,
  trimmedString,
  z,
} from '../validate.js';
import { emitState } from '../sse.js';
import type { ProjectRow, RepoRow, RunRow, UserRow, WorkflowRow } from '../db/rows.js';
import {
  REPO_ROLES,
  MERGE_METHODS,
  AUTOPILOT_WHEN_STUCK,
  toMergeMethod,
  toAutopilotWhenStuck,
  type MergeMethod,
  type AutopilotWhenStuck,
} from '@friday/shared';
import type {
  LearningData,
  McpServerStatus,
  MemoryTiers,
  ProjectCodeMap,
  ProjectContext,
  ProjectDetail,
  RepoBranches,
} from '@friday/shared';

export const projectsRouter = Router();

// ---------- request shapes ----------
//
// Every handler parses its params, query and body through one of these before it
// touches the database. Checks a schema cannot make - that a name is not already
// taken, that a repo belongs to this project, that a branch exists - stay in the
// handler, after the parse, with the wording they always had.

const projectParams = z.object({ id: idSchema });
const repoParams = projectParams.extend({ repoId: idSchema });
const memoryTierParams = projectParams.extend({ tier: enumOf(memoryService.TIERS) });

// Absolute paths and clone URLs are long; the caps only keep a runaway body out.
const repoSourceBody = z.object({
  path: trimmedString(4000).optional(),
  cloneUrl: trimmedString(2000).optional(),
});

// ---------- dashboard (the landing page) ----------

projectsRouter.get('/dashboard', (req, res) => {
  res.json(dashboard.getDashboard((req as AuthedRequest).user));
});

// ---------- projects ----------

const projectCreateBody = z.object({
  name: trimmedString(200).default(''),
  root_path: trimmedString(4000).default(''),
  // Repos found inside the chosen folder and ticked on the create form.
  repos: z
    .array(z.object({ path: trimmedString(4000).default(''), is_default: z.coerce.boolean().default(false) }))
    .default([]),
  repo: repoSourceBody.optional(),
});

projectsRouter.post('/projects', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const body = parseBody(projectCreateBody, req.body);
  const name = body.name;
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,40}$/.test(name))
    throw new HttpError(400, 'project name must be 1-40 chars: letters, digits, spaces, - or _');
  if (one('SELECT id FROM projects WHERE lower(name) = lower(?)', name))
    throw new HttpError(400, 'a project with this name already exists');
  // A chosen folder is where every repo of this project is cloned and where its
  // memory lives, so it is fixed at creation; blank keeps the default slot.
  const rootPath = body.root_path;
  if (rootPath && !path.isAbsolute(rootPath)) throw new HttpError(400, 'the project folder must be an absolute path');
  const id = insert('projects', {
    name,
    dir: name,
    root_path: rootPath ? path.resolve(rootPath) : null,
    created_by: user.id,
    created_at: nowIso(),
  });
  insert('project_members', { project_id: id, user_id: user.id, role: 'admin' });
  const p = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', id)!;
  fs.mkdirSync(projectDir(p), { recursive: true });
  memoryService.ensureProjectMemory(p);
  seedBuiltinWorkflows(id, user.id);

  // One repo that cannot be registered - a name already taken, a folder that
  // stopped being a repo between the scan and the save - is reported rather than
  // failing the whole project: the others are still worth having, and the rest can
  // be added later.
  const skipped: string[] = [];
  let defaultRepoId: number | null = null;
  for (const entry of body.repos.slice(0, 100)) {
    if (!entry.path) continue;
    try {
      const repoId = await addRepo(id, p, { path: entry.path });
      if (entry.is_default) defaultRepoId = repoId;
    } catch (err) {
      skipped.push(`${path.basename(entry.path)}: ${errorMessage(err)}`);
    }
  }
  if (body.repo && (body.repo.path || body.repo.cloneUrl)) {
    defaultRepoId = await addRepo(id, p, body.repo);
  }
  // Nothing marked, but repos came in: the first one is a better default than none,
  // because "no default" means every new task starts with an empty repo field.
  if (!defaultRepoId) {
    defaultRepoId =
      one<Pick<RepoRow, 'id'>>('SELECT id FROM repos WHERE project_id = ? ORDER BY id LIMIT 1', id)?.id ?? null;
  }
  if (defaultRepoId) update('projects', id, { default_repo_id: defaultRepoId });

  // New functionality is what Feature is for, so a fresh project starts with it
  // as the default rather than leaving start to guess alphabetically - unless
  // more than one repository just came in, which calls for the cross-repository
  // workflow instead (docs/product-tasks-plan.md, Phase 3b). Decided last,
  // since the choice depends on how many repos actually got registered above.
  const defaultWorkflowId = defaultWorkflowFor(id);
  if (defaultWorkflowId) update('projects', id, { default_workflow_id: defaultWorkflowId });

  emitState();
  res.json({ ...one<ProjectRow>('SELECT * FROM projects WHERE id = ?', id), skipped });
});

projectsRouter.get('/projects/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const p = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId)!;
  const payload: ProjectDetail = {
    project: {
      id: p.id,
      name: p.name,
      // requireProject above already refused a non-member, so this is never null.
      role: projectRole(user, projectId)!,
      auto_run: !!p.auto_run,
      max_concurrent: Number(p.max_concurrent ?? 2),
      max_run_cost: Number(p.max_run_cost ?? 0),
      auto_approve_plans: !!p.auto_approve_plans,
      path: projectDir(p),
      prefix: p.prefix ?? null,
      default_repo_id: p.default_repo_id ?? null,
      default_workflow_id: p.default_workflow_id ?? null,
      merge_method: toMergeMethod(p.merge_method),
      autopilot: !!p.autopilot,
      autopilot_paused_reason: p.autopilot_paused_reason ?? null,
      autopilot_when_stuck: toAutopilotWhenStuck(p.autopilot_when_stuck),
      auto_merge: !!p.auto_merge,
      autopilot_max_turns: p.autopilot_max_turns ?? null,
      autopilot_max_hours: p.autopilot_max_hours ?? null,
      github_account: p.github_account ?? null,
      // The three rungs a stage's `rung` resolves through, defaults included.
      model_ladder: modelLadder.getLadder(projectId),
      // The project's media choices and per-run media budget, defaults filled in.
      video: projectVideoSettings(projectId),
    },
    repos: many<RepoRow>('SELECT * FROM repos WHERE project_id = ? ORDER BY name', projectId).map(repoPublic),
    labels: many('SELECT * FROM labels WHERE project_id = ? ORDER BY name', projectId),
    members: many<UserRow & { project_role: string }>(
      `SELECT u.*, m.role AS project_role FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = ?`,
      projectId,
    ).map(r => ({ ...publicUser(r), project_role: r.project_role })),
    workflows: many<Pick<WorkflowRow, 'id' | 'name' | 'description' | 'source' | 'definition'>>(
      'SELECT id, name, description, source, definition FROM workflows WHERE project_id = ? ORDER BY name',
      projectId,
    ).map(({ definition, ...w }) => ({
      ...w,
      // Read here so the New Task dialog can leave the Video workflow to the Videos tab.
      target: targetOf(parseJson<{ target?: unknown } | null>(definition, null)),
    })),
    spend: one<{ s: number }>('SELECT COALESCE(SUM(cost_usd), 0) s FROM runs WHERE project_id = ?', projectId)!.s,
  };
  res.json(payload);
});

// Only the keys actually sent are written; the rest of the project is left alone.
const projectPatchBody = z.object({
  name: z.string().optional(),
  auto_run: z.coerce.boolean().optional(),
  max_concurrent: z.number().optional(),
  max_run_cost: z.number().optional(),
  auto_approve_plans: z.coerce.boolean().optional(),
  default_repo_id: patchId,
  default_workflow_id: patchId,
  prefix: z.string().optional(),
  merge_method: z.enum(MERGE_METHODS as [MergeMethod, ...MergeMethod[]]).optional(),
  // Autopilot for the whole project (docs/autopilot-plan.md, Chunk B). Turning
  // it on also turns auto_run on; any write to it clears the circuit breaker's
  // pause, which only a person's press does. The pause reason itself is never
  // sent by a client.
  autopilot: z.boolean().optional(),
  // Auto-merge (Chunk C): merge a finished task's pull request when counter_merge
  // agrees. Its own switch; it does not touch Autopilot or the breaker's pause.
  auto_merge: z.boolean().optional(),
  // Per-feature caps on agent turns and wall-clock hours (Chunk D); null clears one.
  autopilot_max_turns: z.number().int().min(1).max(1_000_000).nullable().optional(),
  autopilot_max_hours: z.number().int().min(1).max(10_000).nullable().optional(),
  autopilot_when_stuck: z.enum(AUTOPILOT_WHEN_STUCK as [AutopilotWhenStuck, ...AutopilotWhenStuck[]]).optional(),
  // Likewise services/modelLadder.ts: the rungs sent are merged into the
  // project's ladder, and a rung nobody mentions keeps what it had.
  model_ladder: z.unknown().optional(),
  // services/media/videoSettings.ts owns this shape: the whole object is
  // replaced, and every provider and model in it is checked against the registry.
  video: z.unknown().optional(),
});

projectsRouter.patch('/projects/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  const body = parseBody(projectPatchBody, req.body);
  const patch: Record<string, unknown> = {};
  if (body.name !== undefined) {
    const name = body.name.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,40}$/.test(name)) throw new HttpError(400, 'invalid project name');
    const clash = one<Pick<ProjectRow, 'id'>>(
      'SELECT id FROM projects WHERE lower(name) = lower(?) AND id != ?',
      name,
      projectId,
    );
    if (clash) throw new HttpError(400, 'a project with this name already exists');
    patch.name = name; // dir stays stable on rename
  }
  if (body.auto_run !== undefined) patch.auto_run = body.auto_run ? 1 : 0;
  if (body.max_concurrent !== undefined) {
    if (!Number.isInteger(body.max_concurrent) || body.max_concurrent < 1 || body.max_concurrent > 10)
      throw new HttpError(400, 'max concurrent runs must be 1-10');
    patch.max_concurrent = body.max_concurrent;
  }
  if (body.max_run_cost !== undefined) {
    if (body.max_run_cost < 0 || body.max_run_cost > 500)
      throw new HttpError(400, 'per-run budget must be 0 (off) to 500');
    patch.max_run_cost = body.max_run_cost;
  }
  if (body.auto_approve_plans !== undefined) patch.auto_approve_plans = body.auto_approve_plans ? 1 : 0;
  // The repo new tasks target when nobody picks one. Empty clears it, which puts
  // the repo field back to "choose every time".
  if (body.default_repo_id !== undefined) {
    if (body.default_repo_id === null) {
      patch.default_repo_id = null;
    } else {
      const repo = one<Pick<RepoRow, 'id'>>(
        'SELECT id FROM repos WHERE id = ? AND project_id = ?',
        body.default_repo_id,
        projectId,
      );
      if (!repo) throw new HttpError(400, 'repo not found in this project');
      patch.default_repo_id = repo.id;
    }
  }
  // The workflow a new task starts on when nobody picks one. Empty clears it,
  // which puts start back to guessing (the project's Feature workflow, then the
  // first by name).
  if (body.default_workflow_id !== undefined) {
    if (body.default_workflow_id === null) {
      patch.default_workflow_id = null;
    } else {
      const workflow = one<Pick<WorkflowRow, 'id'>>(
        'SELECT id FROM workflows WHERE id = ? AND project_id = ?',
        body.default_workflow_id,
        projectId,
      );
      if (!workflow) throw new HttpError(400, 'workflow not found in this project');
      patch.default_workflow_id = workflow.id;
    }
  }
  if (body.merge_method !== undefined) patch.merge_method = body.merge_method;
  if (body.autopilot !== undefined) {
    patch.autopilot = body.autopilot ? 1 : 0;
    patch.autopilot_paused_reason = null;
    if (body.autopilot) patch.auto_run = 1;
  }
  if (body.auto_merge !== undefined) patch.auto_merge = body.auto_merge ? 1 : 0;
  if (body.autopilot_max_turns !== undefined) patch.autopilot_max_turns = body.autopilot_max_turns;
  if (body.autopilot_max_hours !== undefined) patch.autopilot_max_hours = body.autopilot_max_hours;
  if (body.autopilot_when_stuck !== undefined) patch.autopilot_when_stuck = body.autopilot_when_stuck;
  if (body.prefix !== undefined) {
    const prefix = body.prefix.trim().toUpperCase();
    if (prefix === '') {
      patch.prefix = null;
    } else {
      if (!/^[A-Z0-9]{1,10}$/.test(prefix)) throw new HttpError(400, 'prefix must be 1-10 letters/digits');
      patch.prefix = prefix;
    }
  }
  // The ladder is a setting of its own rather than a column, so it is written
  // before the row patch and refuses the whole request when a rung is unusable.
  if (body.model_ladder !== undefined) modelLadder.setLadder(projectId, body.model_ladder);
  if (body.video !== undefined) saveVideoSettings(projectId, body.video);
  update('projects', projectId, patch);
  emitState({ project_id: projectId });
  if (body.autopilot) runner.handOpenQuestions(projectId); // newly driven tasks' open questions go to the counter agent
  if (patch.auto_run === 1) scheduler.kick(projectId); // switching intake on pulls immediately
  res.json({ ok: true });
});

projectsRouter.delete('/projects/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  const active = one<Pick<RunRow, 'id'>>(
    `SELECT id FROM runs WHERE project_id = ? AND status IN ('running','waiting')`,
    projectId,
  );
  if (active) throw new HttpError(400, 'cancel active runs before deleting the project');
  docs.removeAllForProject(projectId);
  run('DELETE FROM projects WHERE id = ?', projectId);
  emitState();
  res.json({ ok: true, note: 'project data removed from Friday; files on disk were kept' });
});

// ---------- repos ----------

async function addRepo(
  projectId: number,
  p: Pick<ProjectRow, 'dir' | 'root_path'>,
  body: { path?: string; cloneUrl?: string },
): Promise<number> {
  let finalPath: string;
  let repoName: string;
  if (body.cloneUrl) {
    repoName =
      String(body.cloneUrl)
        .replace(/\.git$/, '')
        .split(/[/:]/)
        .filter(Boolean)
        .pop() ?? '';
    if (!repoName) throw new HttpError(400, 'could not derive a repo name from that URL');
    finalPath = path.join(projectDir(p), repoName);
    if (fs.existsSync(finalPath)) throw new HttpError(400, `${repoName} already exists in this project folder`);
    await gitops.clone(String(body.cloneUrl), finalPath);
  } else {
    finalPath = path.resolve(String(body.path ?? ''));
    if (!(await gitops.isGitRepo(finalPath))) throw new HttpError(400, `${finalPath} is not a git repository`);
    repoName = path.basename(finalPath);
  }
  if (one('SELECT id FROM repos WHERE project_id = ? AND name = ?', projectId, repoName)) {
    throw new HttpError(400, `repo "${repoName}" is already registered in this project`);
  }
  return insert('repos', {
    project_id: projectId,
    name: repoName,
    path: finalPath,
    default_branch: await gitops.defaultBranch(finalPath),
    has_remote: (await gitops.hasRemote(finalPath)) ? 1 : 0,
    created_at: nowIso(),
  });
}

projectsRouter.post('/projects/:id/repos', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  const p = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId)!;
  const repoId = await addRepo(projectId, p, parseBody(repoSourceBody, req.body));
  emitState();
  // A repository brings its Claude setup with it; read it in right away.
  try {
    repoContext.startSync(projectId, repoId);
  } catch {
    /* a sync already running picks it up next time */
  }
  res.json(one('SELECT * FROM repos WHERE id = ?', repoId));
});

// The branches a repo offers: the base-branch dropdown in Project Settings and
// the branch switcher in the sidebar's status row are both built from this one
// list.
projectsRouter.get('/projects/:id/repos/:repoId/branches', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId, repoId } = parseParams(repoParams, req.params);
  requireProject(user, projectId);
  const repo = one<RepoRow>('SELECT * FROM repos WHERE id = ? AND project_id = ?', repoId, projectId);
  if (!repo) throw new HttpError(404, 'repo not found');
  const payload: RepoBranches = { branches: await gitops.listBranches(repo.path), current: repo.default_branch };
  res.json(payload);
});

// Sets the branch new task branches start from, and/or what part of the product
// this repo is and which of its project siblings it consumes. Every later run
// branches off the base branch and its PRs target it; active runs keep the base
// they started with. Role and consumes changes are a person's decision, so
// setRepoRole (services/repos.ts) is where they are validated and written.
const repoPatchBody = z.object({
  default_branch: trimmedString(300).optional(),
  role: enumOf(REPO_ROLES).nullable().optional(),
  consumes: z.array(idSchema).optional(),
});

projectsRouter.patch('/projects/:id/repos/:repoId', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId, repoId } = parseParams(repoParams, req.params);
  requireProject(user, projectId, { admin: true });
  const repo = one<RepoRow>('SELECT * FROM repos WHERE id = ? AND project_id = ?', repoId, projectId);
  if (!repo) throw new HttpError(404, 'repo not found');
  const { default_branch: branch, role, consumes } = parseBody(repoPatchBody, req.body);
  if (branch !== undefined) {
    const branches = await gitops.listBranches(repo.path);
    if (!branches.includes(branch)) throw new HttpError(400, `"${branch}" is not a branch of this repo`);
    update('repos', repo.id, { default_branch: branch });
  }
  if (role !== undefined || consumes !== undefined) setRepoRole(projectId, repo.id, { role, consumes });
  emitState();
  res.json({ ok: true, note: 'new runs branch from it and their PRs target it; active runs keep their base' });
});

projectsRouter.delete('/projects/:id/repos/:repoId', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId, repoId } = parseParams(repoParams, req.params);
  requireProject(user, projectId, { admin: true });
  run('DELETE FROM repos WHERE id = ? AND project_id = ?', repoId, projectId);
  emitState();
  res.json({ ok: true, note: 'unregistered from Friday; the folder on disk was kept' });
});

// ---------- members ----------

const memberBody = z.object({ user_id: idSchema, role: enumOf(['admin', 'member']).default('member') });

projectsRouter.post('/projects/:id/members', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  const body = parseBody(memberBody, req.body);
  const target = one<UserRow>('SELECT * FROM users WHERE id = ?', body.user_id);
  if (!target) throw new HttpError(404, 'user not found');
  const role = body.role;
  run(
    'INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, ?) ON CONFLICT(project_id, user_id) DO UPDATE SET role = excluded.role',
    projectId,
    target.id,
    role,
  );
  emitState();
  res.json({ ok: true });
});

projectsRouter.delete('/projects/:id/members/:userId', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  run(
    'DELETE FROM project_members WHERE project_id = ? AND user_id = ?',
    projectId,
    parseParams(projectParams.extend({ userId: idSchema }), req.params).userId,
  );
  emitState();
  res.json({ ok: true });
});

// ---------- labels ----------

const labelBody = z.object({
  // The 1-24 range keeps its own wording, which names the field the form shows.
  name: trimmedString(200).default(''),
  color: trimmedString()
    .refine(c => /^#[0-9a-fA-F]{6}$/.test(c), 'must be a hex color like #6e8bff')
    .default('#6e8bff'),
});

projectsRouter.post('/projects/:id/labels', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const { name, color } = parseBody(labelBody, req.body);
  if (!name || name.length > 24) throw new HttpError(400, 'label name required (max 24 chars)');
  if (one('SELECT id FROM labels WHERE project_id = ? AND name = ?', projectId, name))
    throw new HttpError(400, 'label already exists');
  const id = insert('labels', { project_id: projectId, name, color });
  emitState();
  res.json(one('SELECT * FROM labels WHERE id = ?', id));
});

projectsRouter.delete('/projects/:id/labels/:labelId', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId, labelId } = parseParams(projectParams.extend({ labelId: idSchema }), req.params);
  requireProject(user, projectId);
  run('DELETE FROM labels WHERE id = ? AND project_id = ?', labelId, projectId);
  emitState();
  res.json({ ok: true });
});

// ---------- memory ----------

// Each tier is a folder of markdown files; the routes below are per file.
function memoryTier(req: Request): { tier: memoryService.Tier; project: ProjectRow } {
  const user = (req as AuthedRequest).user;
  const { id: projectId, tier } = parseParams(memoryTierParams, req.params);
  requireProject(user, projectId);
  return { tier, project: one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId)! };
}

// ---------- MCP servers the project's agents may use ----------

// Which servers this project's agents may use, and which of those may write.
// mcp.saveSettings still drops any name that is not an available server.
const mcpSettingsBody = z.object({
  enabled: z.array(z.string()).default([]),
  write: z.array(z.string()).default([]),
});

projectsRouter.get('/projects/:id/mcp', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const { refresh } = parseQuery(z.object({ refresh: trimmedString().optional() }), req.query);
  await mcp.health({ refresh: refresh === '1' }).catch(() => {});
  const servers: McpServerStatus[] = mcp.status(projectId);
  res.json({ servers });
});

projectsRouter.put('/projects/:id/mcp', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  mcp.saveSettings(projectId, parseBody(mcpSettingsBody, req.body));
  emitState();
  const servers: McpServerStatus[] = mcp.status(projectId);
  res.json({ servers });
});

// Ask the server what tools it has, so read-only can be enforced by name.
projectsRouter.post('/projects/:id/mcp/:name/discover', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  const { name } = parseParams(projectParams.extend({ name: z.string() }), req.params);
  const server = mcp.available(projectId).find(s => s.name === name);
  if (!server) throw new HttpError(404, 'no such MCP server on this project');
  const tools = await mcp.discoverTools(server);
  emitState();
  const servers: McpServerStatus[] = mcp.status(projectId);
  res.json({ tools, servers });
});

// ---------- what the repositories already carry for Claude ----------

projectsRouter.get('/projects/:id/context', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const payload: ProjectContext = repoContext.status(projectId);
  res.json(payload);
});

// "Refresh repo memory": reads every repository's CLAUDE.md, rules, skills,
// commands, agents, hooks and MCP setup into the project's memory, or one
// repository's when a repo_id is given. Answers at once; the repos land one by
// one through the state stream.
projectsRouter.post('/projects/:id/context/sync', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  const { repo_id: repoId } = parseBody(z.object({ repo_id: optionalId }), req.body);
  repoContext.startSync(projectId, repoId ?? undefined);
  const payload: ProjectContext = repoContext.status(projectId);
  res.status(202).json(payload);
});

// ---------- the code map: docs/map/, kept fresh by the PR that changes the code ----------

projectsRouter.get('/projects/:id/code-map', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const payload: ProjectCodeMap = await codeMap.status(projectId);
  res.json(payload);
});

// Generates the map for a repository that has none, or refreshes the base
// branch of one that does. Answers at once; the repos land one by one through
// the state stream (docs/code-map-plan.md).
projectsRouter.post('/projects/:id/code-map/sync', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  const { repo_id: repoId } = parseBody(z.object({ repo_id: optionalId }), req.body);
  codeMap.startSync(projectId, user.id, repoId ?? undefined);
  const payload: ProjectCodeMap = await codeMap.status(projectId);
  res.status(202).json(payload);
});

projectsRouter.get('/projects/:id/memory', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const p = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId)!;
  const payload: MemoryTiers = memoryService.listAll(p);
  res.json(payload);
});

// ---------- lessons learned from failures ----------

projectsRouter.get('/projects/:id/lessons', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const payload: LearningData = {
    project_prefix:
      one<Pick<ProjectRow, 'prefix'>>('SELECT prefix FROM projects WHERE id = ?', projectId)?.prefix ?? null,
    lessons: learning.listLessons(projectId, true).filter(l => l.tier !== 'assistant'),
    about_you: learning.assistantLessons(user.id, true),
    incidents: learning.listIncidents(projectId),
    stats: learning.stats(projectId),
  };
  res.json(payload);
});

// learning.upsertLesson and learning.editLesson own the "a lesson needs a
// situation and a rule" and status checks, so the schemas only settle the shape.
const LESSON_TIERS = ['project', 'system', 'global', 'assistant'] satisfies learning.Tier[];

const lessonCreateBody = z.object({
  tier: enumOf(LESSON_TIERS).default('project'),
  situation: z.string().default(''),
  symptom: z.string().optional(),
  rule: z.string().default(''),
  stage_ids: z.array(z.string()).optional(),
  keywords: z.array(z.string()).optional(),
  category: enumOf(learning.LESSON_CATEGORIES).optional(),
});

const lessonPatchBody = z.object({
  situation: z.string().optional(),
  symptom: z.string().optional(),
  rule: z.string().optional(),
  status: z.string().optional(),
  tier: z.string().optional(),
  category: z.string().optional(),
});

projectsRouter.post('/projects/:id/lessons', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const body = parseBody(lessonCreateBody, req.body);
  const lesson = learning.upsertLesson(projectId, {
    tier: body.tier,
    situation: body.situation,
    symptom: body.symptom,
    rule: body.rule,
    scope: { stage_ids: body.stage_ids, keywords: body.keywords },
    provenance: 'human',
    confidence: 0.7,
    category: body.category,
  });
  emitState();
  res.json(lesson);
});

function lessonInProject(req: Request): learning.Lesson {
  const user = (req as AuthedRequest).user;
  const { id: projectId, lid } = parseParams(projectParams.extend({ lid: idSchema }), req.params);
  requireProject(user, projectId);
  const lesson = learning.getLesson(lid);
  if (!lesson || (lesson.project_id != null && lesson.project_id !== projectId))
    throw new HttpError(404, 'lesson not found');
  return lesson;
}

projectsRouter.patch('/projects/:id/lessons/:lid', (req, res) => {
  const lesson = lessonInProject(req);
  res.json(learning.editLesson(lesson.id, parseBody(lessonPatchBody, req.body)));
});

projectsRouter.delete('/projects/:id/lessons/:lid', (req, res) => {
  const lesson = lessonInProject(req);
  learning.deleteLesson(lesson.id);
  res.json({ ok: true });
});

// memoryService.normalizeName owns what a file may be called, and says so in its
// own words - so the schemas here only insist on a string.
const memoryFileBody = z.object({ name: z.string().default(''), content: z.string().optional() });
const memoryFilePatchBody = z.object({ name: z.string().optional(), content: z.string().optional() });
const memoryFileParams = memoryTierParams.extend({ name: z.string() });

projectsRouter.post('/projects/:id/memory/:tier/files', (req, res) => {
  const { tier, project } = memoryTier(req);
  const body = parseBody(memoryFileBody, req.body);
  res.json(memoryService.createFile(tier, project, body.name, body.content));
});

projectsRouter.put('/projects/:id/memory/:tier/files/:name', (req, res) => {
  const { tier, project } = memoryTier(req);
  let name = parseParams(memoryFileParams, req.params).name;
  const body = parseBody(memoryFilePatchBody, req.body);
  let file: memoryService.MemoryFile | null = null;
  if (body.name !== undefined) {
    file = memoryService.renameFile(tier, project, name, body.name);
    name = file.name;
  }
  if (body.content !== undefined) file = memoryService.writeFile(tier, project, name, body.content);
  if (!file) throw new HttpError(400, 'nothing to update');
  res.json(file);
});

projectsRouter.delete('/projects/:id/memory/:tier/files/:name', (req, res) => {
  const { tier, project } = memoryTier(req);
  memoryService.deleteFile(tier, project, parseParams(memoryFileParams, req.params).name);
  res.json({ ok: true });
});

projectsRouter.post('/projects/:id/memory/:tier/optimize', async (req, res) => {
  const { tier, project } = memoryTier(req);
  res.json(await memoryService.optimizeTier(tier, project));
});

// The compose box on the Memory page: a human writes a rough note, optionally
// picks a category, and Friday refines it and appends it to that category's file
// (or lessons.md without one), same as the reflection agent would after a run.
const memoryEntryBody = z.object({
  text: z.string().default(''),
  category: enumOf(learning.LESSON_CATEGORIES).optional(),
});
projectsRouter.post('/projects/:id/memory/:tier/entries', async (req, res) => {
  const { tier, project } = memoryTier(req);
  const user = (req as AuthedRequest).user;
  const body = parseBody(memoryEntryBody, req.body);
  res.json(await memoryService.addEntry(tier, project, body.text, user.name, body.category ?? null));
});
