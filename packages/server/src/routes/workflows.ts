import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { one, many, insert, update, run, parseJson } from '../db.js';
import { requireProject, type AuthedRequest } from '../auth.js';
import {
  normalizeWorkflow,
  workflowFromYaml,
  workflowToYaml,
  TOOLS,
  PERMISSION_MODES,
  CHECK_EXHAUSTED,
  JUDGE_DEFAULTS,
  MAX_CHECK_ROUNDS,
  DEFAULT_CHECK_ROUNDS,
  type WorkflowDef,
  type StageDef,
} from '../workflow-schema.js';
import { getModels } from '../services/models.js';
import { resolveStageExtends } from '../services/stagePresets.js';
import * as workflowDraft from '../services/workflowDraft.js';
import * as runner from '../services/runner.js';
import { SEED_WORKFLOWS_DIR } from '../env.js';
import { errorMessage, HttpError, nowIso, str } from '../util.js';
import { id as idSchema, parseBody, parseParams, z } from '../validate.js';
import { emitState } from '../sse.js';
import type { WorkflowRow, TaskRow } from '../db/rows.js';
import type { PromptPreview, StageTemplate, StageWrite, Workflow, WorkflowDraft } from '@friday/shared';

type WorkflowWithTaskCount = WorkflowRow & { tasks?: number };

export const workflowsRouter = Router();

// ---------- request shapes ----------
//
// Every handler below parses its params and body through one of these before it
// touches the database. `normalizeWorkflow` (workflow-schema.ts) already
// validates a definition body on its own zod schema and throws plain Errors
// with asserted messages for it - these schemas only settle the envelope
// around that call: which project/workflow, and whether the definition
// arrived as YAML text or a JSON object. `workflowDraft.ts`'s generate/write-stage
// inputs are free-text prompts the service itself duck-types field by field
// (see normalizeInput there), so their envelope is left as unknown rather than
// re-declaring a shape here.

const projectParams = z.object({ projectId: idSchema });
const workflowParams = projectParams.extend({ id: idSchema });
const draftParams = z.object({ id: idSchema });

const workflowSaveBody = z.object({
  yaml: z.string().optional(),
  definition: z.unknown().optional(),
  source: z.string().optional(),
  origin_id: z.string().nullish(),
});

const previewPromptBody = z.object({
  task_id: z
    .unknown()
    .optional()
    .transform(v => (v != null ? Number(v) : null)),
  workflow: z
    .unknown()
    .optional()
    .transform((v): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})),
  stage: z
    .unknown()
    .optional()
    .transform((v): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})),
});

const wfPublic = (row: WorkflowWithTaskCount): Workflow => ({
  id: row.id,
  project_id: row.project_id,
  name: row.name,
  description: row.description,
  // A plain TEXT column, so the row type widens it; those three are the only
  // values seeding, the editor and the marketplace importer ever write.
  source: row.source as Workflow['source'],
  updated_at: row.updated_at ?? row.created_at,
  definition: parseJson<WorkflowDef | null>(row.definition, null),
  // How many tasks are set to run on it, so the list can say which workflows
  // are in use before someone deletes or reshapes one.
  tasks: row.tasks != null ? Number(row.tasks) : undefined,
});

workflowsRouter.get('/projects/:projectId/workflows', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  res.json({
    workflows: many<WorkflowWithTaskCount>(
      `SELECT w.*, (SELECT COUNT(*) FROM tasks t WHERE t.workflow_id = w.id) AS tasks FROM workflows w WHERE w.project_id = ? ORDER BY w.name`,
      projectId,
    ).map(wfPublic),
    // The check block keeps the builder in step with the normalizer: its "add
    // judge" prefills exactly what the server would fill in, and its rounds
    // picker stops where the cap is.
    options: {
      models: getModels(),
      tools: TOOLS,
      permissionModes: PERMISSION_MODES,
      check: {
        exhausted: CHECK_EXHAUSTED,
        maxRounds: MAX_CHECK_ROUNDS,
        defaultRounds: DEFAULT_CHECK_ROUNDS,
        judgeDefaults: JUDGE_DEFAULTS,
      },
    },
  });
});

workflowsRouter.get('/projects/:projectId/workflows/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId, id } = parseParams(workflowParams, req.params);
  requireProject(user, projectId);
  const row = one<WorkflowRow>('SELECT * FROM workflows WHERE id = ? AND project_id = ?', id, projectId);
  if (!row) throw new HttpError(404, 'workflow not found');
  res.json({ ...wfPublic(row), yaml: workflowToYaml(parseJson<WorkflowDef>(row.definition, {} as WorkflowDef)) });
});

function resolveDefinition(body: { yaml?: string; definition?: unknown }): WorkflowDef {
  if (typeof body.yaml === 'string' && body.yaml.trim()) return workflowFromYaml(body.yaml);
  return normalizeWorkflow(body.definition);
}

workflowsRouter.post('/projects/:projectId/workflows', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  const body = parseBody(workflowSaveBody, req.body);
  const def = resolveDefinition(body);
  if (one('SELECT id FROM workflows WHERE project_id = ? AND name = ?', projectId, def.name)) {
    throw new HttpError(400, `a workflow named "${def.name}" already exists in this project`);
  }
  const id = insert('workflows', {
    project_id: projectId,
    name: def.name,
    description: def.description,
    definition: JSON.stringify(def),
    source: body.source === 'marketplace' ? 'marketplace' : 'custom',
    origin_id: body.origin_id ?? null,
    created_by: user.id,
    created_at: nowIso(),
    updated_at: null,
  });
  emitState({ project_id: projectId });
  res.json(wfPublic(one<WorkflowRow>('SELECT * FROM workflows WHERE id = ?', id)!));
});

workflowsRouter.put('/projects/:projectId/workflows/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId, id } = parseParams(workflowParams, req.params);
  requireProject(user, projectId, { admin: true });
  const row = one<WorkflowRow>('SELECT * FROM workflows WHERE id = ? AND project_id = ?', id, projectId);
  if (!row) throw new HttpError(404, 'workflow not found');
  const body = parseBody(workflowSaveBody, req.body);
  const def = resolveDefinition(body);
  const clash = one<Pick<WorkflowRow, 'id'>>(
    'SELECT id FROM workflows WHERE project_id = ? AND name = ? AND id != ?',
    projectId,
    def.name,
    row.id,
  );
  if (clash) throw new HttpError(400, `a workflow named "${def.name}" already exists in this project`);
  // source is the workflow's origin (builtin/custom/marketplace) and survives edits;
  // editing a builtin no longer re-labels it as custom.
  update('workflows', row.id, {
    name: def.name,
    description: def.description,
    definition: JSON.stringify(def),
    updated_at: nowIso(),
  });
  emitState({ project_id: projectId });
  res.json(wfPublic(one<WorkflowRow>('SELECT * FROM workflows WHERE id = ?', row.id)!));
});

workflowsRouter.delete('/projects/:projectId/workflows/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId, id } = parseParams(workflowParams, req.params);
  requireProject(user, projectId, { admin: true });
  const row = one<WorkflowRow>('SELECT * FROM workflows WHERE id = ? AND project_id = ?', id, projectId);
  if (!row) throw new HttpError(404, 'workflow not found');
  run('DELETE FROM workflows WHERE id = ?', row.id);
  emitState({ project_id: projectId });
  res.json({ ok: true });
});

// Export as YAML (marketplace interchange format).
workflowsRouter.get('/projects/:projectId/workflows/:id/yaml', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId, id } = parseParams(workflowParams, req.params);
  requireProject(user, projectId);
  const row = one<WorkflowRow>('SELECT * FROM workflows WHERE id = ? AND project_id = ?', id, projectId);
  if (!row) throw new HttpError(404, 'workflow not found');
  const def = parseJson<WorkflowDef>(row.definition, {} as WorkflowDef);
  res.setHeader('Content-Type', 'text/yaml');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${def.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.yaml"`,
  );
  res.send(workflowToYaml(def));
});

// ---------- describe it ----------

// Starts the designer and answers before it has written a word: the draft is a
// row the page watches. Nothing is saved as a workflow until the human presses
// Save on the draft it produced.
workflowsRouter.post('/projects/:projectId/workflows/generate', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  // normalizeInput (workflowDraft.ts) duck-types every field of this free-text
  // draft request itself and gives its own errors, so the envelope stays unknown.
  const body = parseBody(z.unknown(), req.body);
  // startDraft (services/workflowDraft.ts) is typed `any` - not ours to change here.
  const payload = workflowDraft.startDraft(projectId, user.id, body) as WorkflowDraft;
  res.status(202).json(payload);
});

// "Write with AI" on one stage: the note, the stage as it is in the editor and
// the workflow around it go to the designer; the instructions come back in
// the same request.
workflowsRouter.post('/projects/:projectId/workflows/write-stage', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  const body = parseBody(z.unknown(), req.body);
  const payload: StageWrite = await workflowDraft.writeStagePrompt(projectId, body);
  res.json(payload);
});

// "Preview prompt" on one stage: what its agent would receive, around one of
// the project's tasks (the latest, unless one is named) or a placeholder.
workflowsRouter.post('/projects/:projectId/workflows/preview-prompt', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const tasks = many<Pick<TaskRow, 'id' | 'title'>>(
    'SELECT id, title FROM tasks WHERE project_id = ? ORDER BY COALESCE(updated_at, created_at) DESC, id DESC LIMIT 20',
    projectId,
  );
  const body = parseBody(previewPromptBody, req.body);
  const task = (body.task_id != null ? tasks.find(t => t.id === body.task_id) : undefined) ?? tasks[0] ?? null;
  // The stage as it is mid-edit, not as the normalizer would demand it: a
  // preview of an unfinished stage is exactly when this is useful. `extends`
  // is resolved the same way normalizeWorkflow resolves it, so a stage that
  // names a preset previews with the preset's model/rung/check and its own
  // prompt appended to the preset's - see resolveStageExtends (stagePresets.ts).
  const rawStage = resolveStageExtends(body.stage) as Record<string, unknown>;
  const stage = {
    ...rawStage,
    id: str(rawStage.id ?? 'stage') || 'stage',
    title: str(rawStage.title ?? 'Stage') || 'Stage',
    prompt: str(rawStage.prompt ?? ''),
  } as StageDef;
  const wf = { ...body.workflow, name: str(body.workflow.name ?? 'Workflow') || 'Workflow' } as WorkflowDef;
  const payload: PromptPreview = {
    prompt: runner.previewStagePrompt(projectId, wf, stage, task?.id ?? null),
    task,
    tasks,
  };
  res.json(payload);
});

workflowsRouter.get('/workflow-drafts/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(draftParams, req.params);
  const draft = workflowDraft.getDraftOrThrow(id);
  requireProject(user, draft.project_id);
  // publicDraft (services/workflowDraft.ts) is typed `any` - not ours to change here.
  const payload = workflowDraft.publicDraft(draft) as WorkflowDraft;
  res.json(payload);
});

workflowsRouter.delete('/workflow-drafts/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(draftParams, req.params);
  const draft = workflowDraft.getDraftOrThrow(id);
  requireProject(user, draft.project_id);
  workflowDraft.deleteDraft(draft.id);
  res.json({ ok: true });
});

// The stages the builtins are made of, for the editor's "add stage" menu: a
// stage added from here reads exactly as the seed it came from. The Video
// builtin's stages only make sense in a video workspace, so they are not offered.
workflowsRouter.get('/workflows/stage-templates', (_req, res) => {
  const out: { workflow: string; stage: StageDef }[] = [];
  if (fs.existsSync(SEED_WORKFLOWS_DIR)) {
    for (const f of fs
      .readdirSync(SEED_WORKFLOWS_DIR)
      .filter(f => /\.ya?ml$/i.test(f))
      .sort()) {
      try {
        const def = workflowFromYaml(fs.readFileSync(path.join(SEED_WORKFLOWS_DIR, f), 'utf8'));
        if (def.target === 'video') continue;
        for (const stage of def.stages) out.push({ workflow: def.name, stage });
      } catch {
        /* a bad seed is reported at boot; the menu just goes without it */
      }
    }
  }
  const templates: StageTemplate[] = out;
  res.json({ templates });
});

// Validate without saving (used live by the builder's YAML view).
workflowsRouter.post('/workflows/validate', (req, res) => {
  try {
    const body = parseBody(workflowSaveBody, req.body);
    const def = resolveDefinition(body);
    res.json({ ok: true, definition: def, yaml: workflowToYaml(def) });
  } catch (err) {
    res.json({ ok: false, error: errorMessage(err) });
  }
});
