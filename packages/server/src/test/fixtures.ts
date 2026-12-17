import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Router } from 'express';
import { vi, type Mock } from 'vitest';
import { insert, one, run as dbRun } from '../db.js';
import { PROJECTS_DIR } from '../env.js';
import { HttpError, nowIso } from '../util.js';
import type { WorkflowDef } from '../workflow-schema.js';

// Shared builders and HTTP scaffolding for server test files. Every builder is a
// thin wrapper over insert() that fills in the columns a row needs and returns
// the fields callers actually read - never the row itself - so a test stays
// readable without every file re-deriving the same fixture from scratch.

// ---------- users ----------

export interface MakeUserOpts {
  role?: 'owner' | 'admin' | 'member';
  name?: string;
}

export interface UserFixture {
  id: number;
  email: string;
  name: string;
  role: string;
  avatar_color: string;
}

export function makeUser(opts: MakeUserOpts = {}): UserFixture {
  const role = opts.role ?? 'member';
  const email = `test-${crypto.randomUUID()}@example.com`;
  const name = opts.name ?? `Test ${role}`;
  const avatar_color = '#000';
  const id = insert('users', {
    email,
    name,
    password_hash: null,
    role,
    avatar_color,
    created_at: nowIso(),
  });
  return { id, email, name, role, avatar_color };
}

/** An owner bypasses project_members entirely (see auth.projectRole). */
export function makeOwner(opts: { name?: string } = {}): UserFixture {
  return makeUser({ role: 'owner', name: opts.name });
}

// ---------- projects ----------

export interface MakeProjectOpts {
  owner?: number | null;
  name?: string;
  dir?: string;
  /** Creates a real folder under PROJECTS_DIR (named after `dir`, or a random one) so
   * routes that check the project folder exists (startDraft, sync repos) find one. */
  onDisk?: boolean;
  prefix?: string | null;
  rootPath?: string | null;
  verification?: unknown;
  maxConcurrent?: number;
  /** projects.video (ProjectVideoSettings), stringified; omitted leaves no media choices. */
  video?: unknown;
  // Autopilot for the whole project; true also turns auto_run on, as the PATCH does.
  autopilot?: boolean;
  /** The circuit breaker's pause reason; while set no task is driven. */
  autopilotPausedReason?: string | null;
  /** Auto-merge (docs/autopilot-plan.md, Chunk C): merge a finished task's pull request. Default off. */
  autoMerge?: boolean;
  /** Autopilot budget caps (Chunk D): agent turns and wall-clock hours per feature; null is no cap. */
  autopilotMaxTurns?: number | null;
  autopilotMaxHours?: number | null;
  /** How pull requests land: squash (the default), merge or rebase. */
  mergeMethod?: 'squash' | 'merge' | 'rebase';
}

export interface ProjectFixture {
  id: number;
  dir: string;
  root: string | null;
}

export function makeProject(opts: MakeProjectOpts = {}): ProjectFixture {
  const dir = opts.dir ?? (opts.onDisk ? `proj-${crypto.randomUUID()}` : '/tmp/x');
  if (opts.onDisk) fs.mkdirSync(path.join(PROJECTS_DIR, dir), { recursive: true });
  const row: Record<string, unknown> = {
    name: opts.name ?? `Test Project ${crypto.randomUUID()}`,
    dir,
    created_by: opts.owner ?? null,
    created_at: nowIso(),
  };
  if (opts.prefix !== undefined) row.prefix = opts.prefix;
  if (opts.rootPath !== undefined) row.root_path = opts.rootPath;
  if (opts.video !== undefined) row.video = JSON.stringify(opts.video);
  if (opts.verification !== undefined) {
    row.verification = opts.verification ? JSON.stringify(opts.verification) : null;
  }
  const id = insert('projects', row as never);
  if (opts.maxConcurrent !== undefined) {
    dbRun('UPDATE projects SET auto_run = 1, max_concurrent = ? WHERE id = ?', opts.maxConcurrent, id);
  }
  if (opts.autopilot !== undefined) {
    dbRun(
      'UPDATE projects SET autopilot = ?, auto_run = CASE WHEN ? = 1 THEN 1 ELSE auto_run END WHERE id = ?',
      opts.autopilot ? 1 : 0,
      opts.autopilot ? 1 : 0,
      id,
    );
  }
  if (opts.autopilotPausedReason !== undefined) {
    dbRun('UPDATE projects SET autopilot_paused_reason = ? WHERE id = ?', opts.autopilotPausedReason, id);
  }
  if (opts.autoMerge !== undefined)
    dbRun('UPDATE projects SET auto_merge = ? WHERE id = ?', opts.autoMerge ? 1 : 0, id);
  if (opts.autopilotMaxTurns !== undefined)
    dbRun('UPDATE projects SET autopilot_max_turns = ? WHERE id = ?', opts.autopilotMaxTurns, id);
  if (opts.autopilotMaxHours !== undefined)
    dbRun('UPDATE projects SET autopilot_max_hours = ? WHERE id = ?', opts.autopilotMaxHours, id);
  if (opts.mergeMethod !== undefined) dbRun('UPDATE projects SET merge_method = ? WHERE id = ?', opts.mergeMethod, id);
  return { id, dir, root: opts.rootPath ?? null };
}

export function joinProject(projectId: number, userId: number, role: 'admin' | 'member' = 'member'): void {
  insert('project_members', { project_id: projectId, user_id: userId, role });
}

export function makeGithubConnection(
  projectId: number,
  userId: number,
  login: string,
  opts: { token?: string; avatarUrl?: string | null; scope?: string } = {},
): number {
  return insert('github_connections', {
    project_id: projectId,
    user_id: userId,
    login,
    avatar_url: opts.avatarUrl ?? null,
    access_token: opts.token ?? `token-for-${login}`,
    scope: opts.scope ?? 'repo',
    created_at: nowIso(),
  });
}

export function cleanupProject(projectId: number): void {
  dbRun('DELETE FROM projects WHERE id = ?', projectId);
}

// ---------- repos ----------

export interface MakeRepoOpts {
  name?: string;
  path?: string;
  /** When given (and `path` is not), the repo's path is path.join(root, name). */
  root?: string;
  defaultBranch?: string;
  hasRemote?: boolean;
  fullName?: string | null;
  cloneUrl?: string | null;
  source?: string;
  isReference?: boolean;
  /** The repository's part in the product; null (the default) means unknown. */
  role?: string | null;
  /** Ids of the project's other repositories this one consumes. */
  consumes?: number[];
  /** 'set' once a person saved the role; 'proposed' (the default) otherwise. */
  roleSource?: 'proposed' | 'set';
}

export interface RepoFixture {
  id: number;
  name: string;
  path: string;
}

export function makeRepo(projectId: number, opts: MakeRepoOpts = {}): RepoFixture {
  const name = opts.name ?? 'repo';
  const repoPath = opts.path ?? (opts.root ? path.join(opts.root, name) : `/tmp/${name}`);
  const id = insert('repos', {
    project_id: projectId,
    name,
    path: repoPath,
    default_branch: opts.defaultBranch ?? 'main',
    has_remote: opts.hasRemote ? 1 : 0,
    created_at: nowIso(),
    full_name: opts.fullName ?? null,
    clone_url: opts.cloneUrl ?? null,
    source: opts.source ?? 'local',
    is_reference: opts.isReference ? 1 : 0,
    last_synced_at: null,
    role: opts.role ?? null,
    consumes: JSON.stringify(opts.consumes ?? []),
    role_source: opts.roleSource ?? 'proposed',
  });
  return { id, name, path: repoPath };
}

// ---------- workflows ----------

/** The single-stage "Feature" definition most tests reach for when the stage
 * content itself is not what's under test. */
export function defaultWorkflowDef(name = 'Feature'): WorkflowDef {
  return {
    name,
    description: '',
    stages: [
      {
        id: 'plan',
        title: 'Plan',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: [],
        gate: 'auto',
        retry: 0,
        maxTurns: 60,
        timeoutMin: 25,
        prompt: 'do it',
      },
    ],
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
  };
}

export interface MakeWorkflowOpts {
  name?: string;
  definition?: WorkflowDef;
  source?: string;
}

export interface WorkflowFixture {
  id: number;
  name: string;
}

export function makeWorkflow(projectId: number, opts: MakeWorkflowOpts = {}): WorkflowFixture {
  const name = opts.name ?? opts.definition?.name ?? 'Feature';
  const definition = opts.definition ?? defaultWorkflowDef(name);
  const id = insert('workflows', {
    project_id: projectId,
    name,
    description: '',
    definition: JSON.stringify(definition),
    source: opts.source ?? 'custom',
    origin_id: null,
    created_by: null,
    created_at: nowIso(),
    updated_at: null,
  });
  return { id, name };
}

// ---------- tasks ----------

/** A task whose workflow targets video (docs/video-plan.md): never driven by Autopilot, no pull request. */
export function makeVideoTask(projectId: number, opts: MakeTaskOpts = {}): ReturnType<typeof makeTask> {
  const wf =
    one<{ id: number }>(`SELECT id FROM workflows WHERE project_id = ? AND name = 'FixtureVideo'`, projectId) ??
    makeWorkflow(projectId, {
      name: 'FixtureVideo',
      definition: { ...defaultWorkflowDef('FixtureVideo'), target: 'video' },
    });
  return makeTask(projectId, { ...opts, workflowId: wf.id });
}

export interface MakeTaskOpts {
  title?: string;
  description?: string;
  status?: string;
  priority?: string;
  workflowId?: number | null;
  position?: number;
  createdBy?: number | null;
  createdAt?: string;
  dueDate?: string | null;
  parentId?: number | null;
  assigneeId?: number | null;
  holdRun?: boolean;
  // light | standard | deep - how much thinking the task is worth, which shifts
  // each stage's rung when it starts. Omitted leaves the column on its default.
  effortLevel?: string;
  // Task #122: the task's own Autopilot setting - true explicit on, false
  // explicit off, null or omitted follow the feature and then the project.
  autopilot?: boolean | null;
}

export interface TaskFixture {
  id: number;
}

export function makeTask(projectId: number, opts: MakeTaskOpts = {}): TaskFixture {
  const row: Record<string, unknown> = {
    project_id: projectId,
    title: opts.title ?? 'Do the thing',
    description: opts.description ?? '',
    status: opts.status ?? 'ready',
    priority: opts.priority ?? 'P2',
    position: opts.position ?? 1,
    created_at: opts.createdAt ?? nowIso(),
    updated_at: null,
  };
  if (opts.workflowId !== undefined) row.workflow_id = opts.workflowId;
  if (opts.createdBy !== undefined) row.created_by = opts.createdBy;
  if (opts.dueDate !== undefined) row.due_date = opts.dueDate;
  if (opts.parentId !== undefined) row.parent_id = opts.parentId;
  if (opts.assigneeId !== undefined) row.assignee_id = opts.assigneeId;
  if (opts.holdRun !== undefined) row.hold_run = opts.holdRun ? 1 : 0;
  if (opts.effortLevel !== undefined) row.effort_level = opts.effortLevel;
  if (opts.autopilot !== undefined && opts.autopilot !== null) row.autopilot_mode = opts.autopilot ? 'on' : 'off';
  const id = insert('tasks', row as never);
  return { id };
}

// ---------- runs ----------

export interface MakeRunOpts {
  workflowId?: number | null;
  status?: string;
  stageIndex?: number;
  /** Stringified verbatim as runs.stages; shape is whatever the stage machinery
   * under test expects, so callers build it themselves (see runner/state.ts). */
  stages?: unknown[];
  /** Stringified verbatim as runs.workflow_def; defaults to '{}'. */
  workflowDef?: unknown;
  workflowName?: string;
  branch?: string;
  worktree?: string;
  baseBranch?: string | null;
  prUrl?: string | null;
  cost?: number;
  error?: string | null;
  startedBy?: number | null;
  startedAt?: string;
  /** Agent turns the run has used, for a feature's turn budget. */
  turns?: number;
  finishedAt?: string | null;
  /** 'repo' (the default) or 'project' - docs/product-tasks-plan.md, Phase 2. */
  scope?: 'repo' | 'project';
  /** The task workspace directory for a project-scope run; null (the default) for a repo-scope one. */
  workspace?: string | null;
  /** runs.token, the secret a video stage's friday-media shim sends; null (the default) is none. */
  token?: string | null;
}

export interface RunFixture {
  id: number;
  taskId: number;
}

/** `repoId` is nullable so a caller can build a project-scope run (`scope: 'project'`),
 * which has no repository of its own. */
export function makeRun(taskId: number, projectId: number, repoId: number | null, opts: MakeRunOpts = {}): RunFixture {
  const id = insert('runs', {
    task_id: taskId,
    project_id: projectId,
    repo_id: repoId,
    scope: opts.scope ?? 'repo',
    workspace: opts.workspace ?? null,
    workflow_id: opts.workflowId ?? null,
    workflow_name: opts.workflowName ?? 'Feature',
    workflow_def: opts.workflowDef !== undefined ? JSON.stringify(opts.workflowDef) : '{}',
    status: opts.status ?? 'done',
    stage_index: opts.stageIndex ?? 0,
    stages: opts.stages !== undefined ? JSON.stringify(opts.stages) : '[]',
    branch: opts.branch ?? 'friday/x',
    worktree: opts.worktree ?? '/tmp/wt',
    base_branch: opts.baseBranch ?? 'main',
    pr_url: opts.prUrl ?? null,
    cost_usd: opts.cost ?? 0,
    turns: opts.turns ?? 0,
    error: opts.error ?? null,
    started_by: opts.startedBy ?? null,
    started_at: opts.startedAt ?? nowIso(),
    finished_at: opts.finishedAt ?? null,
    token: opts.token ?? null,
  });
  return { id, taskId };
}

// ---------- media jobs ----------

export interface MakeMediaJobOpts {
  runId?: number | null;
  kind?: 'clip' | 'still' | 'voice' | 'music';
  provider?: string;
  model?: string;
  /** Stringified verbatim as media_jobs.params (a MediaCall); defaults to a 16:9 still. */
  params?: unknown;
  paramHash?: string;
  status?: 'pending' | 'running' | 'done' | 'failed';
  vendorJobId?: string | null;
  outPath?: string;
  attachmentId?: number | null;
  estimate?: number;
  cost?: number;
  createdAt?: string;
}

export function makeMediaJob(projectId: number, taskId: number, opts: MakeMediaJobOpts = {}): { id: number } {
  const kind = opts.kind ?? 'still';
  const id = insert('media_jobs', {
    project_id: projectId,
    task_id: taskId,
    run_id: opts.runId ?? null,
    stage_id: 'produce',
    scene: null,
    kind,
    provider: opts.provider ?? 'fake',
    model: opts.model ?? `fake-${kind}`,
    resolution: null,
    params: JSON.stringify(opts.params ?? { kind: 'still', req: { prompt: 'a fixture', aspect: '16:9' } }),
    param_hash: opts.paramHash ?? crypto.randomUUID(),
    status: opts.status ?? 'done',
    vendor_job_id: opts.vendorJobId ?? null,
    out_path: opts.outPath ?? '/tmp/wt/media/fixture.png',
    attachment_id: opts.attachmentId ?? null,
    estimate_usd: opts.estimate ?? 0,
    cost_usd: opts.cost ?? 0,
    seconds: null,
    cached: 0,
    error: null,
    error_code: null,
    created_at: opts.createdAt ?? nowIso(),
    finished_at: null,
  });
  return { id };
}

// ---------- evidence ----------

/** A recorded evidence set for a task; 'passed' unless said otherwise. */
export function makeEvidenceSet(
  taskId: number,
  opts: { status?: 'passed' | 'failed' | 'error'; flow?: string; summary?: string } = {},
): { id: number } {
  const id = insert('evidence_sets', {
    task_id: taskId,
    run_id: null,
    stage_id: 'verify',
    round: null,
    status: opts.status ?? 'passed',
    flow: opts.flow ?? 'checkout',
    target: null,
    video_attachment_id: null,
    manifest: '{}',
    summary: opts.summary ?? null,
    started_at: null,
    finished_at: null,
    created_at: nowIso(),
    baseline: 0,
    drift: null,
  });
  return { id };
}

// ---------- labels / comments / questions ----------

export function makeLabel(projectId: number, opts: { name?: string; color?: string } = {}): { id: number } {
  const id = insert('labels', {
    project_id: projectId,
    name: opts.name ?? `Label ${crypto.randomUUID()}`,
    color: opts.color ?? '#fff',
  });
  return { id };
}

export function makeComment(
  taskId: number,
  opts: { kind?: 'user' | 'friday'; userId?: number | null; body?: string } = {},
): { id: number } {
  const id = insert('comments', {
    task_id: taskId,
    kind: opts.kind ?? 'user',
    user_id: opts.userId ?? null,
    body: opts.body ?? 'a comment',
    created_at: nowIso(),
  });
  return { id };
}

export interface MakeQuestionOpts {
  stageId?: string;
  stageIndex?: number;
  kind?: string;
  question?: string;
  options?: string[];
  context?: string;
  fullText?: string | null;
  answer?: string | null;
  answeredBy?: number | null;
  answeredAt?: string | null;
  planQuestions?: unknown[] | null;
}

export function makeQuestion(taskId: number, runId: number, opts: MakeQuestionOpts = {}): { id: number } {
  const id = insert('questions', {
    task_id: taskId,
    run_id: runId,
    stage_id: opts.stageId ?? 'plan',
    stage_index: opts.stageIndex ?? 0,
    kind: opts.kind ?? 'gate',
    question: opts.question ?? 'Review the "Plan" stage output.',
    options: JSON.stringify(opts.options ?? ['Approve and continue', 'Request changes (add a note)', 'Abort run']),
    context: opts.context ?? 'Gate on stage "Plan"',
    full_text: opts.fullText ?? null,
    plan_questions: opts.planQuestions ? JSON.stringify(opts.planQuestions) : null,
    answer: opts.answer ?? null,
    answered_by: opts.answeredBy ?? null,
    created_at: nowIso(),
    answered_at: opts.answer ? (opts.answeredAt ?? nowIso()) : null,
  });
  return { id };
}

// ---------- Autopilot decisions ----------

export interface MakeDecisionOpts {
  runId?: number | null;
  questionId?: number | null;
  stageId?: string;
  kind?: string;
  verdict?: string;
  answer?: string | null;
  reasoning?: string;
  cost?: number;
  reopenedAt?: string | null;
}

/** A decisions row, settled ('approve') unless said otherwise; 'pending' has no decided_at. */
export function makeDecision(projectId: number, taskId: number, opts: MakeDecisionOpts = {}): { id: number } {
  const verdict = opts.verdict ?? 'approve';
  const id = insert('decisions', {
    project_id: projectId,
    task_id: taskId,
    run_id: opts.runId ?? null,
    question_id: opts.questionId ?? null,
    stage_id: opts.stageId ?? 'plan',
    kind: opts.kind ?? 'gate',
    verdict,
    answer: opts.answer ?? null,
    reasoning: opts.reasoning ?? (verdict === 'park' ? 'The ticket leaves it open.' : 'It matches the ticket.'),
    cost_usd: opts.cost ?? 0,
    created_at: nowIso(),
    decided_at: verdict === 'pending' ? null : nowIso(),
    reopened_at: opts.reopenedAt ?? null,
  });
  return { id };
}

// ---------- proposed tasks ----------

export interface MakeProposalOpts {
  umbrellaId?: number | null;
  sourceRunId?: number | null;
  sourceStageId?: string;
  source?: 'stage' | 'lead_spawn' | 'follow_up';
  title?: string;
  description?: string;
  dependsOn?: (number | string)[];
  blocksMe?: boolean;
  status?: 'pending' | 'accepted' | 'rejected' | 'merged';
  createdTaskId?: number | null;
}

export function makeProposal(projectId: number, sourceTaskId: number, opts: MakeProposalOpts = {}): { id: number } {
  const id = insert('task_proposals', {
    project_id: projectId,
    umbrella_id: opts.umbrellaId ?? null,
    source_task_id: sourceTaskId,
    source_run_id: opts.sourceRunId ?? null,
    source_stage_id: opts.sourceStageId ?? 'implement',
    source: opts.source ?? 'stage',
    title: opts.title ?? 'Add the missing migration',
    description: opts.description ?? '',
    depends_on: JSON.stringify(opts.dependsOn ?? []),
    blocks_me: opts.blocksMe ? 1 : 0,
    status: opts.status ?? 'pending',
    created_task_id: opts.createdTaskId ?? null,
    merged_into_task_id: null,
    decided_by: null,
    decided_via: null,
    reason: '',
    decision_id: null,
    created_at: nowIso(),
    decided_at: null,
  });
  return { id };
}

export function makePlanSession(projectId: number, opts: { name?: string; status?: string } = {}): { id: number } {
  const now = nowIso();
  const id = insert('plan_sessions', {
    project_id: projectId,
    name: opts.name ?? 'Whiteboard',
    model: 'sonnet',
    effort: 'medium',
    claude_session_id: null,
    status: opts.status ?? 'idle',
    cost_usd: 0,
    created_by: null,
    created_at: now,
    updated_at: now,
  });
  return { id };
}

// ---------- HTTP scaffolding ----------
//
// Every route test fakes auth the same way: a middleware that loads req.user
// straight from the users table instead of going through the real cookie
// session (auth.ts/requireAuth), because these tests are about the route
// handlers, not the login flow. startTestApp keeps that one convention in one
// place: the caller mounts a router (or several) and gets back a server that
// resolves req.user either from a fixed default user, or per-request from a
// `fixture_uid` cookie set by fetchAs - so one running server can answer as
// more than one user without needing a new listen()/close() cycle per user.

export interface StartTestAppOpts {
  defaultUserId?: number;
}

export interface TestApp {
  baseUrl: string;
  close: () => Promise<void>;
  fetchAs: (userId: number, path: string, init?: RequestInit) => Promise<Response>;
}

const FIXTURE_COOKIE = 'fixture_uid';

export function startTestApp(routers: Router | Router[], opts: StartTestAppOpts = {}): Promise<TestApp> {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const cookie = String(req.headers.cookie ?? '');
    const match = new RegExp(`(?:^|; )${FIXTURE_COOKIE}=(\\d+)`).exec(cookie);
    const userId = match ? Number(match[1]) : (opts.defaultUserId ?? null);
    if (userId != null) {
      req.user = one('SELECT id, email, name, role, avatar_color FROM users WHERE id = ?', userId);
    }
    next();
  });
  for (const router of Array.isArray(routers) ? routers : [routers]) app.use('/api', router);
  app.use((err: any, _req: any, res: any, _next: any) => {
    const status = err instanceof HttpError ? err.status : 400;
    res.status(status).json({ error: err.message ?? 'unexpected error' });
  });
  const server = http.createServer(app);
  return new Promise(resolve => {
    server.listen(0, () => {
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      resolve({
        baseUrl,
        close: () => new Promise<void>(r => server.close(() => r())),
        fetchAs: (userId, p, init) =>
          fetch(`${baseUrl}${p}`, {
            ...init,
            headers: { ...(init?.headers ?? {}), cookie: `${FIXTURE_COOKIE}=${userId}` },
          }),
      });
    });
  });
}

/**
 * Runs `fn` against a server with a single fixed identity for the whole
 * request lifetime - the shape almost every route test file used to hand-roll
 * (an express app, a fake-auth middleware closed over one userId, a router,
 * the shared error handler, listen(0), then close()).
 */
export async function withApp(
  userId: number,
  routers: Router | Router[],
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const app = await startTestApp(routers, { defaultUserId: userId });
  try {
    await fn(app.baseUrl);
  } finally {
    await app.close();
  }
}

// ---------- services/claude.js mock ----------

/**
 * The vi.fn() every file mocks '../services/claude.js' or './claude.js' with.
 * vi.mock is hoisted above imports, so the call itself has to stay in each test
 * file - this just avoids re-declaring the same `const runClaude = vi.fn();`
 * line and gives it a name that reads at the call site.
 */
export function mockClaude(): Mock<(...args: any[]) => any> {
  return vi.fn();
}

// ---------- assistant jobs ----------

export interface MakeJobOpts {
  status?: string;
  goal?: string;
  pid?: number | null;
  sessionId?: number | null;
  projectId?: number | null;
  token?: string | null;
}

export function makeJob(userId: number, opts: MakeJobOpts = {}): { id: number; userId: number } {
  const now = nowIso();
  const id = insert('assistant_jobs', {
    user_id: userId,
    session_id: opts.sessionId ?? null,
    project_id: opts.projectId ?? null,
    goal: opts.goal ?? 'test goal',
    status: opts.status ?? 'running',
    token: opts.token ?? null,
    pid: opts.pid ?? null,
    model: '',
    created_at: now,
    updated_at: now,
  });
  return { id, userId };
}
