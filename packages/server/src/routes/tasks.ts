import { Router } from 'express';
import { db, one, many, insert, update, run, parseJson } from '../db.js';
import { projectRole, requireProject, type AuthedRequest } from '../auth.js';
import * as runner from '../services/runner.js';
import * as scheduler from '../services/scheduler.js';
import { autoStartHolds } from '../services/autopilotBreaker.js';
import { needYou } from '../services/needYou.js';
import { toDecision } from '../services/feature.js';
import { noteTaskDone } from '../services/featureShipped.js';
import * as improve from '../services/improve.js';
import * as attachments from '../services/attachments.js';
import * as evidence from '../services/evidence.js';
import * as reverify from '../services/reverify.js';
import * as generateEvidence from '../services/generateEvidence.js';
import * as evidenceCompare from '../services/evidenceCompare.js';
import * as fold from '../services/fold.js';
import * as taskUpdates from '../services/taskUpdates.js';
import * as spec from '../services/spec.js';
import * as bulkMerge from '../services/bulkMerge.js';
import * as comments from '../services/comments.js';
import * as taskChat from '../services/taskChat.js';
import {
  PRIORITIES,
  assignTaskRepos,
  createTask,
  resolveWorkflowId,
  setTaskLabels,
  startBatch,
  taskCreateBody,
  taskNumber,
  taskNumberMap,
  taskPublic,
} from '../services/tasks.js';
import * as docs from '../services/docs.js';
import * as proposals from '../services/proposals.js';
import { startPreconditions, startTask } from '../services/startTask.js';
import { videoTaskIds } from '../services/videos.js';
import { taskTarget } from '../services/workflowTarget.js';
import { HttpError, nowIso } from '../util.js';
import {
  enumOf,
  id as idSchema,
  idList,
  nonEmptyString,
  optionalDate,
  optionalId,
  patchId,
  parseBody,
  parseParams,
  parseQuery,
  trimmedString,
  z,
} from '../validate.js';
import { emitState } from '../sse.js';
import { EFFORT_LEVELS, SAY_MODES } from '@friday/shared';
import { mediaCostByRun } from '../services/media/spend.js';
import type {
  BoardData,
  Comment,
  ComposerState,
  CreatedTask as CreatedTaskPayload,
  EvidenceComparison,
  GenerateEvidenceResult,
  Followup,
  RunMessage,
  SayResult,
  SpecVersion,
  StageState,
  TaskBatchResult,
  TaskCreateDependsOn,
  TaskDetail,
  TaskUpdate,
} from '@friday/shared';
import type {
  TaskRow,
  CommentRow,
  RunRow,
  QuestionRow,
  TaskActivityRow,
  TaskSpecVersionRow,
  UserRow,
} from '../db/rows.js';

export const tasksRouter = Router();

// What createTask (services/tasks.ts) hands back, named for the one call site below
// that reads the result (task.id) rather than just forwarding it to res.json.
type CreatedTask = ReturnType<typeof createTask>;

const MANUAL_STATUSES = ['backlog', 'ready', 'review', 'done'] as const;

// A column a human owns. The rest ('running', 'waiting') are Friday's, and a task
// sitting in one of them cannot be dragged by hand.
const isManualStatus = (status: string): boolean => (MANUAL_STATUSES as readonly string[]).includes(status);

// ---------- request shapes ----------
//
// Every handler below parses its params, query and body through these before it
// touches the database, so a route reads typed values rather than coercing each
// field by hand. Semantic checks a schema cannot make - that a workflow belongs to
// this project, that a label exists - stay where they were, after the parse.

const taskParams = z.object({ id: idSchema });
const projectParams = z.object({ projectId: idSchema });

// Who may delete a comment: its author, or a project admin moderating the thread.
// Friday's own comments are part of a run's record, so nobody removes them.
function canDeleteComment(
  user: AuthedRequest['user'],
  projectId: number,
  comment: Pick<CommentRow, 'kind' | 'user_id'>,
): boolean {
  if (comment.kind !== 'user') return false;
  return comment.user_id === user.id || projectRole(user, projectId) === 'admin';
}

// ---------- board ----------

tasksRouter.get('/projects/:projectId/board', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const numberById = taskNumberMap(projectId);
  // Video tasks live on the Videos tab, not the board (docs/video-plan.md).
  const video = new Set(videoTaskIds(projectId));
  const tasks = many<TaskRow>('SELECT * FROM tasks WHERE project_id = ? ORDER BY position', projectId)
    .filter(t => !video.has(t.id))
    .map(t => ({ ...taskPublic(t), task_number: numberById.get(t.id) }));
  type ActiveRunRow = Pick<
    RunRow,
    | 'id'
    | 'task_id'
    | 'workflow_name'
    | 'status'
    | 'stages'
    | 'stage_index'
    | 'cost_usd'
    | 'started_at'
    | 'repo_id'
    | 'scope'
    | 'workflow_def'
  > & { repo_name: string | null };
  const activeRuns = many<ActiveRunRow>(
    `SELECT r.id, r.task_id, r.workflow_name, r.status, r.stages, r.stage_index, r.cost_usd, r.started_at, r.repo_id, r.scope, r.workflow_def, repos.name repo_name
     FROM runs r LEFT JOIN repos ON repos.id = r.repo_id
     WHERE r.project_id = ? AND r.status IN ('running','waiting')`,
    projectId,
  );
  // run_id travels with the question so the Run Console can pair each strip with
  // the question its own run asked, rather than with whatever the task happens to
  // have open - a task running across two repositories has a run and a gate per
  // repository (task #120).
  // `deciding` (task #122): the counter agent holds this question right now -
  // a decisions row still pending (services/runner/autopilot.ts) - so the
  // board says Friday is deciding it rather than that a person is needed.
  const questions = many<
    Pick<
      QuestionRow,
      'id' | 'task_id' | 'run_id' | 'question' | 'options' | 'context' | 'kind' | 'stage_id' | 'created_at'
    > & {
      deciding: number;
    }
  >(
    `SELECT q.id, q.task_id, q.run_id, q.question, q.options, q.context, q.kind, q.stage_id, q.created_at,
        EXISTS (SELECT 1 FROM decisions d WHERE d.question_id = q.id AND d.verdict = 'pending') AS deciding
     FROM questions q JOIN tasks t ON t.id = q.task_id WHERE t.project_id = ? AND ${runner.OPEN_QUESTION_SQL}`,
    projectId,
  ).map(q => ({ ...q, options: parseJson(q.options, []), deciding: !!q.deciding }));
  // Latest run per task: powers the review rows (diffstat, PR) and failure chips.
  const lastRuns = many<Pick<RunRow, 'id' | 'task_id' | 'status' | 'pr_url' | 'diff_stat' | 'error' | 'finished_at'>>(
    `SELECT r.id, r.task_id, r.status, r.pr_url, r.diff_stat, r.error, r.finished_at
     FROM runs r JOIN (SELECT task_id, MAX(id) mid FROM runs WHERE project_id = ? GROUP BY task_id) x ON x.mid = r.id`,
    projectId,
  );
  // All PR URLs for each task, deduped. A multi-repo task creates one run per repo,
  // each with its own PR URL. Reruns and follow-ups reuse the same branch, so we
  // include every distinct non-null URL across all of a task's runs.
  const prRows = many<{ task_id: number; pr_url: string }>(
    `SELECT DISTINCT task_id, pr_url FROM runs WHERE project_id = ? AND pr_url IS NOT NULL`,
    projectId,
  );
  const prsByTask: Record<string, string[]> = {};
  for (const p of prRows) {
    const key = String(p.task_id);
    if (!prsByTask[key]) prsByTask[key] = [];
    prsByTask[key].push(p.pr_url);
  }
  const subtaskCounts = many<{ parent_id: number; total: number; done: number }>(
    `SELECT parent_id, COUNT(*) total, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) done
     FROM tasks WHERE project_id = ? AND parent_id IS NOT NULL GROUP BY parent_id`,
    projectId,
  );
  const commentCounts = many<{ task_id: number; c: number }>(
    `SELECT task_id, COUNT(*) c FROM comments WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?) GROUP BY task_id`,
    projectId,
  );
  // Powers the Review row's "N updates are not in the spec yet" nudge. Never a
  // gate: a task with open updates approves exactly the same as one without.
  const openUpdateCounts = many<{ task_id: number; c: number }>(
    `SELECT task_id, COUNT(*) c FROM task_updates WHERE status = 'open' AND task_id IN (SELECT id FROM tasks WHERE project_id = ?) GROUP BY task_id`,
    projectId,
  );
  // Task #79: which of this project's tasks are waiting on an unfinished sibling
  // from the same whiteboard breakdown - the same condition the scheduler gates
  // on (services/scheduler.ts), surfaced here so a Ready card that is not
  // starting can say why instead of just sitting there.
  const depRows = many<{ task_id: number; blocker_id: number; blocker_title: string }>(
    `SELECT d.task_id, b.id blocker_id, b.title blocker_title
     FROM task_deps d JOIN tasks b ON b.id = d.depends_on_id
     WHERE d.task_id IN (SELECT id FROM tasks WHERE project_id = ?) AND b.status != 'done'`,
    projectId,
  );
  const depsByTask: Record<string, { id: number; task_number?: number; title: string }[]> = {};
  for (const d of depRows) {
    const key = String(d.task_id);
    (depsByTask[key] ??= []).push({
      id: d.blocker_id,
      task_number: numberById.get(d.blocker_id),
      title: d.blocker_title,
    });
  }
  // docs/workflow-simplification-plan.md, Phase 4: umbrellas that came from a
  // plan document, so the board can offer Next wave without a second fetch.
  const planDocRows = many<{ id: number; umbrella_task_id: number }>(
    `SELECT id, umbrella_task_id FROM docs WHERE project_id = ? AND kind = 'plan' AND umbrella_task_id IS NOT NULL`,
    projectId,
  );
  const payload: BoardData = {
    tasks,
    // Drafts the AI is still writing, or has written and nobody has reviewed yet.
    drafts: improve.listDrafts(projectId),
    activeRuns: activeRuns
      .filter(r => !video.has(r.task_id))
      .map(r => {
        const stages = parseJson<StageState[]>(r.stages, []);
        const parked = runner.isParkedLead(r);
        return {
          ...r,
          stages,
          parked,
          // A parked lead's own last action was whatever an agent last wrote,
          // which can be well out of date by the time its block (or a
          // retarget round) actually settles - the bug this fixes showed the
          // stale question of a previous human gate. Its current stage's own
          // summary - the block's running summary, or a retarget's "Sent back
          // to ..." - is what is actually true right now.
          last_line: parked ? (stages[r.stage_index]?.summary ?? '') : runner.lastActionLine(r.id),
          // The column is plain TEXT; only these two values are ever written.
          scope: r.scope === 'project' ? ('project' as const) : ('repo' as const),
        };
      }),
    questions: questions.filter(q => !video.has(q.task_id)),
    lastRunByTask: Object.fromEntries(lastRuns.map(r => [r.task_id, r])),
    prsByTask,
    subtaskCounts: Object.fromEntries(subtaskCounts.map(s => [s.parent_id, { total: s.total, done: s.done }])),
    commentCounts: Object.fromEntries(commentCounts.map(c => [c.task_id, c.c])),
    openUpdateCounts: Object.fromEntries(openUpdateCounts.map(c => [c.task_id, c.c])),
    mergeAllJob: bulkMerge.jobFor(projectId),
    depsByTask,
    planDocByTask: Object.fromEntries(planDocRows.map(d => [d.umbrella_task_id, d.id])),
    leads: runner.boardLeads(projectId, activeRuns),
    pendingProposals: proposals.pendingCount(projectId),
    budgetHeldByTask: autoStartHolds(tasks),
    needYou: needYou(projectId, tasks),
  };
  res.json(payload);
});

// ---------- CRUD ----------

// The form sends spec_source when what it is submitting is (possibly lightly
// edited) AI-drafted content it is displaying for review, not something typed
// from scratch. `start` is the "Start working" button: create the task and
// start it in the same request, instead of leaving it to sit in Backlog.
//
// depends_on is "Add subtask" with dependencies (docs/product-tasks-plan.md,
// Phase 5a): real task ids this new task waits on, each required to share its
// own parent_id - see addDependsOn below. Declared on this route's own schema
// rather than on the shared taskCreateBody in services/tasks.ts: the batch
// route below extends that same base with its own depends_on, an index into
// the batch rather than a task id (0 is a normal first-row reference there),
// and the two must never be validated as the same shape.
const taskCreateRequest = taskCreateBody.extend({
  spec_source: enumOf(['create', 'improve']).default('create'),
  start: z.boolean().optional(),
  depends_on: idList.nullish(),
});

// "Add subtask" with dependencies (docs/product-tasks-plan.md, Phase 5a): every
// id in depends_on must name a task that shares the new task's own parent_id -
// its sibling under the same umbrella, or another top-level task when this one
// has none - so an edge can never reach across umbrellas or back at a task
// that turns out not to exist in this project. Reason 'plan' matches what the
// whiteboard batch route below already records for a hand-drawn edge.
function addDependsOn(projectId: number, task: CreatedTask, dependsOn: TaskCreateDependsOn['depends_on'] | null): void {
  if (!dependsOn?.length) return;
  for (const depId of new Set(dependsOn)) {
    const dep = one<Pick<TaskRow, 'id' | 'parent_id'>>(
      'SELECT id, parent_id FROM tasks WHERE id = ? AND project_id = ?',
      depId,
      projectId,
    );
    if (!dep || dep.id === task.id || dep.parent_id !== task.parent_id) {
      throw new HttpError(400, 'depends_on must name tasks with the same parent');
    }
    insert('task_deps', { task_id: task.id, depends_on_id: dep.id, reason: 'plan' });
  }
  emitState({ project_id: projectId });
}

tasksRouter.post('/projects/:projectId/tasks', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const body = parseBody(taskCreateRequest, req.body);
  if (!body.start) {
    const task = createTask(projectId, user.id, body, undefined, body.spec_source);
    addDependsOn(projectId, task, body.depends_on);
    res.json(task);
    return;
  }
  // Refuse before creating anything: a task with nowhere to run would just sit
  // in Backlog anyway, and by then the create would already have happened.
  startPreconditions(projectId, body.workflow_id);
  const task = createTask(projectId, user.id, body, undefined, body.spec_source);
  addDependsOn(projectId, task, body.depends_on);
  const runs = await startTask(task.id, user.id, {});
  const payload: CreatedTaskPayload = { ...task, run_ids: runs.map(r => r.id) };
  res.json(payload);
});

// Task #79: what "Break down into tasks" creates from, instead of the review
// modal posting one ticket at a time (which could half-create a batch on a
// mid-list failure). Calls the same createTask() as the single-ticket route
// above, once per row, so spec versioning, activity, repo/label wiring and
// per-project numbering are untouched - this is reuse of the one creation path,
// not a second one. What is new is task_deps: an edge index j in a row's
// depends_on means "wait for the task created from row j of this same batch",
// so it can only ever point backward within the batch - which makes the result a
// DAG by construction and refuses any edge that would close a cycle.
// One row of a breakdown: a task, plus the edges it wants inside this same batch.
const batchBody = z.object({
  plan_session_id: optionalId,
  // docs/workflow-simplification-plan.md, Phase 4: the plan document these
  // tickets came out of. Its umbrella is written back onto the document in the
  // same transaction, and a document that already has one lends it to this
  // batch instead of gaining a second - which is what makes "break down the
  // changes" and "next wave" land under the parent the first wave made.
  doc_id: optionalId,
  // "Create and start": the children land Ready rather than in Backlog, and the
  // project's auto-run is switched on if it was off, so the queue picks them up
  // without anybody pressing anything else.
  start: z.coerce.boolean().default(false),
  // docs/autopilot-plan.md, Chunk G1, "Confirm and develop": "Create and start", and
  // the umbrella's Autopilot flag is switched on first, so the counter agent is
  // deciding the children's hand-offs from their first stage. Needs an umbrella.
  develop: z.coerce.boolean().default(false),
  // docs/product-tasks-plan.md, Phase 5a: when the breakdown asks for one, every
  // row below lands as this new parent's child rather than as a flat sibling,
  // and the parent becomes an umbrella (services/startTask.ts refuses to run
  // it; its status is derived - db/migrations.ts's 0044 triggers). Same field
  // caps as an ordinary task's own title/description, since it is created
  // through the very same createTask().
  umbrella: z.object({ title: nonEmptyString(), description: z.string().default('') }).optional(),
  tasks: z
    .array(
      taskCreateBody.extend({
        depends_on: z.array(z.number()).default([]),
        overlap_depends_on: z.array(z.number()).default([]),
      }),
    )
    .default([]),
});

tasksRouter.post('/projects/:projectId/tasks/batch', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const {
    tasks: rows,
    plan_session_id: planSessionId,
    umbrella,
    doc_id: docId,
    start,
    develop,
  } = parseBody(batchBody, req.body);
  if (!rows.length) throw new HttpError(400, 'no tasks to create');
  if (develop && !umbrella) throw new HttpError(400, 'developing a feature needs an umbrella to hold it');

  if (planSessionId && !one('SELECT id FROM plan_sessions WHERE id = ? AND project_id = ?', planSessionId, projectId)) {
    throw new HttpError(400, 'plan session not found in this project');
  }
  // The document, and the umbrella it may already have: a second breakdown of
  // the same plan reuses that parent rather than opening a rival one beside it.
  const doc = docId ? docs.forProjectOrThrow(docId, projectId) : null;
  const existingUmbrellaId = doc?.umbrella?.id ?? null;

  // One transaction for the whole batch: the old client loop (one POST per row)
  // could half-create a batch when a row partway through failed, leaving the
  // human unable to tell which tickets had already landed. Either every kept
  // ticket is created, or none are.
  db.exec('BEGIN');
  let created: CreatedTask[];
  let umbrellaId: number | null = null;
  try {
    // The parent lands first, source 'plan_breakdown' like every row below, so
    // every child can be created with its parent_id already in hand. A plan
    // document that has been broken down before hands its umbrella over instead,
    // so the new wave joins the tickets the last one made.
    if (existingUmbrellaId != null) {
      umbrellaId = existingUmbrellaId;
    } else if (umbrella) {
      umbrellaId = createTask(
        projectId,
        user.id,
        { title: umbrella.title, description: umbrella.description },
        'plan_breakdown',
        'create',
      ).id;
    }
    if (doc && umbrellaId != null && doc.umbrella_task_id !== umbrellaId) docs.setUmbrella(doc.id, umbrellaId);
    created = rows.map(row => {
      const task = createTask(
        projectId,
        user.id,
        umbrellaId != null ? { ...row, parent_id: umbrellaId } : row,
        'plan_breakdown',
        'create',
      );
      if (planSessionId) update('tasks', task.id, { plan_session_id: planSessionId });
      return task;
    });

    rows.forEach((row, i) => {
      // Which of this row's depends_on entries the breakdown derived from file
      // overlap rather than the model stating them - see planMode.breakdown().
      // Recorded on the edge as `reason` so a human looking at task_deps later can
      // tell the two apart.
      const overlap = new Set(row.overlap_depends_on);
      const seen = new Set<number>();
      for (const j of row.depends_on) {
        if (!Number.isInteger(j) || j < 0 || j >= i || seen.has(j)) continue; // backward-only: self, forward, and out-of-range/dropped-row edges never reach here
        seen.add(j);
        insert('task_deps', {
          task_id: created[i].id,
          depends_on_id: created[j].id,
          reason: overlap.has(j) ? 'overlap' : 'plan',
        });
      }
    });
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  db.exec('COMMIT');

  // "Create and start": after the batch is safely on the board, not inside the
  // transaction, because switching auto-run on wakes the scheduler and the
  // scheduler must never see a half-written batch.
  // Armed before the children start, so the very first gate is the counter agent's.
  if (develop && umbrellaId != null) runner.setTaskAutopilot(umbrellaId, true, user.id);
  if (start || develop)
    startBatch(
      projectId,
      created.map(t => t.id),
    );

  emitState({ project_id: projectId });
  const payload: TaskBatchResult = { tasks: created, umbrella_id: umbrellaId };
  res.json(payload);
});

// ---------- AI drafts ----------

// Starts an agent that proposes a whole draft for the new-task form, and answers
// before it has written a word: the draft is a row the board watches, not the body of
// this response. Writes nothing to the board - the human still presses Create, and can
// edit or ignore every field first.
const draftBody = z.object({
  title: z.string().default(''),
  description: z.string().default(''),
  priority: enumOf(PRIORITIES).optional(),
  workflow_id: optionalId,
  repo_ids: idList.optional(),
  repo_id: optionalId,
  label_ids: idList.optional(),
  // What the form is holding, so a redraft argues with the level on screen
  // rather than starting from standard again.
  effort_level: enumOf(EFFORT_LEVELS).optional(),
  effort_reason: trimmedString(200).optional(),
  // Auto mode: the agent writes the whole ticket rather than rewriting a filled-in form.
  from_scratch: z.coerce.boolean().default(false),
  attachment_bucket: trimmedString(200).nullish(),
  // Redraft: what the human wants different about the draft on screen.
  feedback: trimmedString(4000).optional(),
});

tasksRouter.post('/projects/:projectId/tasks/improve', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const body = parseBody(draftBody, req.body);
  res.status(202).json(improve.startDraft(projectId, user.id, body, body.attachment_bucket || null));
});

// Taken over by the form, or given up on. Either way the board stops showing it.
tasksRouter.delete('/task-drafts/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const draft = improve.getDraftOrThrow(parseParams(taskParams, req.params).id);
  requireProject(user, draft.project_id);
  improve.deleteDraft(draft.id);
  res.json({ ok: true });
});

tasksRouter.get('/tasks/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const mediaCost = mediaCostByRun(task.id);
  const runs = many<RunRow>('SELECT * FROM runs WHERE task_id = ? ORDER BY id', task.id).map((r, i) => ({
    ...r,
    media_cost_usd: mediaCost.get(r.id) ?? null,
    run_number: i + 1,
    stages: parseJson(r.stages, []),
    workflow_def: undefined,
    scope: r.scope === 'project' ? ('project' as const) : ('repo' as const),
  }));
  type CommentWithUser = CommentRow & { user_name: string | null; avatar_color: string | null };
  const comments = many<CommentWithUser>(
    `SELECT c.*, COALESCE(u.name, c.author_name) AS user_name, u.avatar_color FROM comments c LEFT JOIN users u ON u.id = c.user_id WHERE c.task_id = ? ORDER BY c.id`,
    task.id,
    // The column is a plain TEXT column, so the row type widens it to string; the
    // only three values ever written are the ones Comment names.
  ).map(c => ({ ...c, kind: c.kind as Comment['kind'], can_delete: canDeleteComment(user, task.project_id, c) }));
  const questions = many<QuestionRow>('SELECT * FROM questions WHERE task_id = ? ORDER BY id', task.id).map(q => ({
    ...q,
    options: parseJson(q.options, []),
    plan_questions: parseJson(q.plan_questions, null),
  }));
  type ActivityWithUser = TaskActivityRow & { user_name: string | null };
  const activity = many<ActivityWithUser>(
    `SELECT a.*, u.name AS user_name FROM task_activity a LEFT JOIN users u ON u.id = a.user_id WHERE a.task_id = ? ORDER BY a.id`,
    task.id,
  ).map(a => ({ ...a, data: parseJson(a.data, {}) }));
  const numberById = taskNumberMap(task.project_id);
  const subtasks = many<TaskRow>('SELECT * FROM tasks WHERE parent_id = ? ORDER BY position', task.id).map(t => ({
    ...taskPublic(t),
    task_number: numberById.get(t.id),
  }));
  const parentRow = task.parent_id
    ? one<Pick<TaskRow, 'id' | 'title' | 'status'>>('SELECT id, title, status FROM tasks WHERE id = ?', task.parent_id)
    : null;
  const parent = parentRow ? { ...parentRow, task_number: numberById.get(parentRow.id) } : null;
  // Task #79: the other side of task_deps - every task from the same whiteboard
  // breakdown this one waits on ("blockers"), and every one waiting on this one
  // ("blocking"), regardless of status: unlike the board's depsByTask above (which
  // only cares about the scheduler's current gate), this is the full relation, so
  // a finished blocker still shows as the reason the order was what it was.
  const blockers = many<Pick<TaskRow, 'id' | 'title' | 'status'>>(
    `SELECT t.id, t.title, t.status FROM task_deps d JOIN tasks t ON t.id = d.depends_on_id WHERE d.task_id = ?`,
    task.id,
  ).map(b => ({ ...b, task_number: numberById.get(b.id) }));
  const blocking = many<Pick<TaskRow, 'id' | 'title' | 'status'>>(
    `SELECT t.id, t.title, t.status FROM task_deps d JOIN tasks t ON t.id = d.task_id WHERE d.depends_on_id = ?`,
    task.id,
  ).map(b => ({ ...b, task_number: numberById.get(b.id) }));
  const payload: TaskDetail = {
    task: { ...taskPublic(task), task_number: numberById.get(task.id), spec_version: spec.currentVersion(task.id) },
    parent,
    subtasks,
    comments,
    questions,
    activity,
    runs,
    // The service types this status/kind column as the plain string the row
    // carries; the payload type names the values actually written.
    attachments: attachments.listFor('task', task.id),
    evidence_sets: evidence.listSets(task.id),
    reverify: reverify.status(task.id),
    followups: runner.listFollowUps(task.id) as Followup[],
    updates: taskUpdates.listUpdates(task.id),
    activeRun: runs.find(r => ['running', 'waiting'].includes(r.status)) ?? null,
    // Every message sent to any of this task's runs, oldest first - the thread
    // reads this instead of fetching per run. mode/status/role are plain TEXT
    // columns the row type widens; the only values ever written are the ones
    // RunMessage names.
    messages: runner.listTaskMessages(task.id) as RunMessage[],
    // kind and verdict are plain TEXT columns the row type widens; the only
    // values ever written are the ones Decision names.
    decisions: runner.listDecisions(task.id).map(toDecision),
    blockers,
    blocking,
    target: taskTarget(task.id),
  };
  res.json(payload);
});

// ---------- the box ----------
//
// One text box, one routing decision: taskChat.composerState says what Send
// would do right now, and taskChat.say performs it (docs/task-page-plan.md).

tasksRouter.get('/tasks/:id/composer', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const payload: ComposerState = taskChat.composerState(task.id);
  res.json(payload);
});

const sayBody = z.object({
  text: z.string().default(''),
  mode: enumOf(SAY_MODES).optional(),
});

tasksRouter.post('/tasks/:id/say', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const body = parseBody(sayBody, req.body);
  const payload: SayResult = await taskChat.say(task.id, { id: user.id, name: user.name }, body);
  res.json(payload);
});

// runner.requestFollowUp and taskUpdates.addUpdate own the "say something first"
// check and its wording, so the schemas here only settle the shape.
const followupBody = z.object({
  instruction: z.string().default(''),
  reverify: z.coerce.boolean().default(false),
});

// Quick change: a small revision applied by a single revise session in the
// task's existing worktree - immediately when idle, queued while a run is live.
// A finished task is idle too: its worktree is revived from the branch first.
tasksRouter.post('/tasks/:id/followup', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const body = parseBody(followupBody, req.body);
  res.json(await runner.requestFollowUp(task.id, user.id, body.instruction, { reverify: body.reverify }));
});

// Re-record the branch's flows against the current build, without an agent:
// the product is started from the worktree per the project's recipe, the
// committed flows run, and a new evidence set lands beside the previous one.
tasksRouter.post('/tasks/:id/reverify', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  res.status(202).json(await reverify.request(task.id, user.id));
});

// Generate evidence: come back with a new evidence set on this task, whichever
// way the branch allows. The service picks between re-recording the flows the
// branch already carries and starting an agent to write the first one.
tasksRouter.post('/tasks/:id/evidence/generate', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const payload: GenerateEvidenceResult = await generateEvidence.request(task.id, user.id);
  res.status(202).json(payload);
});

// Two recordings of a flow side by side, step by step, with the stills that
// changed marked. `before` and `after` are evidence set ids on this task.
tasksRouter.get('/tasks/:id/evidence/compare', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const { before, after } = parseQuery(z.object({ before: idSchema, after: idSchema }), req.query);
  const payload: EvidenceComparison = evidenceCompare.compare(task.id, before, after);
  res.json(payload);
});

// Pin a recording as its flow's baseline (or unpin it): later recordings of
// the flow then carry how far they drifted from it.
tasksRouter.post('/tasks/:id/evidence/:setId/baseline', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const { setId } = parseParams(taskParams.extend({ setId: idSchema }), req.params);
  const { on } = parseBody(z.object({ on: z.boolean().default(true) }), req.body);
  const sets = evidenceCompare.setBaseline(task.id, setId, on);
  emitState();
  res.json({ evidence_sets: sets });
});

const interventionBody = z.object({
  body: z.string().default(''),
  mode: enumOf(['append', 'replan']).default('append'),
});

// Add points to a task whose run is still going. Distinct from a follow-up, which
// waits for the run to end and then revises what it produced: this reaches the run
// itself at its next stage boundary.
tasksRouter.post('/tasks/:id/interventions', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const body = parseBody(interventionBody, req.body);
  res.json(runner.addIntervention(task.id, body.body, body.mode, user.id));
});

// ---------- updates: changes asked for after the spec was written ----------

const updateParams = taskParams.extend({ updateId: idSchema });

// Typed directly on the ticket - on any task, whether a run is going or not.
tasksRouter.post('/tasks/:id/updates', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const { body } = parseBody(z.object({ body: z.string().default('') }), req.body);
  res.json(taskUpdates.addUpdate(task.id, body, 'manual', { userId: user.id }));
});

// No AI call: a human decides this by having already written the point into the spec.
tasksRouter.post('/tasks/:id/updates/:updateId/fold', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  res.json(taskUpdates.foldUpdate(task.id, parseParams(updateParams, req.params).updateId));
});

tasksRouter.delete('/tasks/:id/updates/:updateId', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  taskUpdates.deleteUpdate(task.id, parseParams(updateParams, req.params).updateId);
  res.json({ ok: true });
});

// Every field is optional, and only the ones actually sent are written: an absent
// key leaves the column alone, while an explicit null clears it.
const taskPatchBody = z.object({
  title: z
    .string()
    .trim()
    .refine(s => s.length > 0, 'cannot be empty')
    .optional(),
  description: z.string().optional(),
  priority: enumOf(PRIORITIES).optional(),
  due_date: optionalDate.optional(),
  assignee_id: patchId,
  workflow_id: patchId,
  // A person overriding how much thinking this task is worth. It reaches the
  // next stage to start, never the one already running.
  effort_level: enumOf(EFFORT_LEVELS).optional(),
  // The rail's Autopilot switch (task #122): on hands every checkpoint of this
  // task to the counter agent, and any question already open with it; off
  // gives the next checkpoint back to a person; null follows the feature and
  // then the project (services/runner/autopilot.ts).
  autopilot: z.boolean().nullable().optional(),
  // Deliberately a plain string: 'running' and 'waiting' are real statuses, they
  // are just not a human's to set, and the check below says so in those words.
  status: z.string().optional(),
  // Fractional on purpose - the board inserts between two cards by halving the gap.
  position: z.number().optional(),
  label_ids: idList.nullish(),
  repo_ids: idList.nullish(),
  repo_id: patchId,
});

tasksRouter.patch('/tasks/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const body = parseBody(taskPatchBody, req.body);
  const patch: Record<string, unknown> = {};
  // Title and description are spec.record's alone to write - see below - so they are
  // read here but never added to `patch`.
  const specTitle = body.title;
  const specDescription = body.description;
  if (body.priority !== undefined) patch.priority = body.priority;
  if (body.due_date !== undefined) patch.due_date = body.due_date;
  if (body.assignee_id !== undefined) patch.assignee_id = body.assignee_id;
  if (body.workflow_id !== undefined) patch.workflow_id = resolveWorkflowId(task.project_id, body.workflow_id);
  if (body.effort_level !== undefined && body.effort_level !== task.effort_level) {
    patch.effort_level = body.effort_level;
    runner.activity(task.id, user.id, 'effort_level_changed', { from: task.effort_level, to: body.effort_level });
  }
  if (body.autopilot !== undefined) runner.setTaskAutopilot(task.id, body.autopilot, user.id);
  const wasDone = task.status === 'done';
  if (body.status !== undefined && body.status !== task.status) {
    const to = body.status;
    if (!isManualStatus(to)) throw new HttpError(400, 'that column is managed by Friday');
    if (!isManualStatus(task.status)) throw new HttpError(400, 'this task has an active run; cancel it first');
    patch.status = to;
    // A Done task dragged back onto the board (mis-drag, or deliberate reordering)
    // already ran its command; queuing a fresh run was never the intent. hold_run
    // keeps the scheduler's sweep and slot-freed pickup from grabbing it later too -
    // an explicit reopen or manual start is what clears it.
    if (wasDone) patch.hold_run = 1;
    // A task a human canceled sits in Ready on hold (runner/lifecycle.ts's
    // abortRun) so the scheduler leaves it alone. Dragging it onto Ready by hand
    // is the human overriding that themselves, so it must come out of hold here
    // too - otherwise a task held this way could only ever be revived through
    // POST /tasks/:id/start, never by a drag that already looks like "run this".
    else if (to === 'ready') patch.hold_run = 0;
    runner.activity(task.id, user.id, 'status_changed', { from: task.status, to });
  }
  if (body.position !== undefined) patch.position = body.position;
  patch.updated_at = nowIso();
  update('tasks', task.id, patch);
  if (specTitle !== undefined || specDescription !== undefined) {
    spec.record(task.id, { title: specTitle, description: specDescription }, { source: 'edit', userId: user.id });
  }
  if (body.label_ids) setTaskLabels(task.id, body.label_ids, task.project_id);
  // Accept repo_ids (array) or legacy repo_id (scalar) for backward compat.
  if (body.repo_ids !== undefined) {
    assignTaskRepos(task.id, task.project_id, body.repo_ids ?? []);
  } else if (body.repo_id !== undefined) {
    assignTaskRepos(task.id, task.project_id, body.repo_id === null ? [] : [body.repo_id]);
  }
  if (patch.status === 'done') noteTaskDone(task.id);
  emitState();
  if (patch.status === 'ready' && !wasDone) scheduler.kick(task.project_id); // Ready is the machine's queue
  res.json({
    ...taskPublic(one<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!),
    task_number: taskNumber(task.project_id, task.id),
    spec_version: spec.currentVersion(task.id),
  });
});

// ---------- spec history ----------

tasksRouter.get('/tasks/:id/spec-versions', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  // spec.SpecVersion widens `source` to the row's plain string; every value it
  // can hold is one of spec.SpecSource, which is what SpecVersion names.
  const payload: SpecVersion[] = spec.listVersions(task.id).reverse() as SpecVersion[]; // newest first
  res.json(payload);
});

// Restore never rewinds: it writes a fresh version whose content is the old text, so
// history only ever grows and the button can never destroy anything.
tasksRouter.post('/tasks/:id/spec-versions/:version/restore', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const { version: targetVersion } = parseParams(taskParams.extend({ version: idSchema }), req.params);
  const target = one<TaskSpecVersionRow>(
    'SELECT * FROM task_spec_versions WHERE task_id = ? AND version = ?',
    task.id,
    targetVersion,
  );
  if (!target) throw new HttpError(404, 'version not found');
  spec.record(
    task.id,
    { title: target.title, description: target.description },
    { reason: `Restored from version ${targetVersion}`, source: 'restore', userId: user.id },
  );
  emitState();
  res.json({
    ...taskPublic(one<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!),
    task_number: taskNumber(task.project_id, task.id),
    spec_version: spec.currentVersion(task.id),
  });
});

tasksRouter.delete('/tasks/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id, { admin: true });
  if (runner.getActiveRun(task.id)) throw new HttpError(400, 'cancel the active run first');
  // A feature owns its subtasks, so deleting it would pull the rug from under a run in flight.
  const kids = many<{ id: number }>('SELECT id FROM tasks WHERE parent_id = ?', task.id);
  if (kids.some(k => runner.getActiveRun(k.id)))
    throw new HttpError(400, 'a subtask is running; stop it before deleting this feature');
  run('DELETE FROM tasks WHERE id = ?', task.id);
  emitState();
  res.json({ ok: true });
});

// ---------- comments ----------

const commentBody = z.object({
  body: trimmedString().default(''),
  // The composer's checkbox: also file what was said as a ticket update.
  also_update: z.coerce.boolean().default(false),
});

tasksRouter.post('/tasks/:id/comments', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const { body, also_update: alsoUpdate } = parseBody(commentBody, req.body);
  // comments.addComment owns the "@friday" hand-off and the "comment is empty"
  // check; the composer's checkbox is the only thing this route decides.
  res.json(comments.addComment(task.id, user, body, { alsoUpdate }));
});

// A hard delete: comments are a flat list with nothing hanging off them, so there is
// no thread structure a tombstone would preserve. The activity log keeps the record
// that a comment was removed, and by whom.
tasksRouter.delete('/tasks/:id/comments/:commentId', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const comment = one<CommentRow>(
    'SELECT * FROM comments WHERE id = ? AND task_id = ?',
    parseParams(taskParams.extend({ commentId: idSchema }), req.params).commentId,
    task.id,
  );
  if (!comment) throw new HttpError(404, 'comment not found');
  if (comment.kind !== 'user') throw new HttpError(403, "Friday's own comments cannot be deleted");
  if (!canDeleteComment(user, task.project_id, comment)) {
    throw new HttpError(403, 'only the author or a project admin can delete this comment');
  }
  // Only named when someone else's comment is removed; deleting your own reads better
  // without it.
  const author =
    comment.user_id === user.id
      ? null
      : (one<Pick<UserRow, 'name'>>('SELECT name FROM users WHERE id = ?', comment.user_id)?.name ?? null);
  run('DELETE FROM comments WHERE id = ?', comment.id);
  runner.activity(task.id, user.id, 'comment_deleted', author ? { author } : {});
  res.json({ ok: true });
});

// ---------- run lifecycle ----------

// Stop every active run in a project; runs otherwise keep going (they even
// survive server restarts) until a human explicitly stops them.
tasksRouter.post('/projects/:projectId/stop-all', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const stopped = runner.stopAllProjectRuns(projectId);
  res.json({ stopped });
});

// Review column's "Merge All": merges every Review task's PR in board order,
// resolving conflicts as it goes. A second press while one is already running
// just returns its current progress instead of starting a duplicate. task_ids
// scopes the run to what the board actually confirmed with the user - it may
// be a filtered subset of the Review column, not necessarily all of it.
tasksRouter.post('/projects/:projectId/merge-all', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const { task_ids: taskIds } = parseBody(z.object({ task_ids: idList.optional() }), req.body);
  res.json(bulkMerge.startMergeAll(projectId, user.id, taskIds ?? null));
});

// An optional override of what the task itself says to run, and where.
const startBody = z.object({
  workflow_id: patchId,
  repo_ids: idList.nullish(),
  repo_id: patchId,
});

tasksRouter.post('/tasks/:id/start', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const body = parseBody(startBody, req.body);
  const runs = await startTask(task.id, user.id, body);
  res.json({ run_id: runs[0].id, run_ids: runs.map(r => r.id) });
});

// The refine, rather than an enum, so the sentence stays the one this route has
// always answered with.
const finishBody = z.object({
  action: z
    .string()
    .refine(v => ['approve', 'reopen', 'unapprove'].includes(v), 'must be approve, reopen or unapprove'),
  reason: z.string().optional(),
});

tasksRouter.post('/tasks/:id/finish', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const body = parseBody(finishBody, req.body);
  if (body.action === 'approve') {
    update('tasks', task.id, { status: 'done', updated_at: nowIso() });
    runner.activity(task.id, user.id, 'approved', {});
    await runner.cleanupTaskWorktree(task.id);
    noteTaskDone(task.id);
  } else if (body.action === 'reopen') {
    update('tasks', task.id, { status: 'ready', hold_run: 0, updated_at: nowIso() });
    runner.activity(task.id, user.id, 'reopened', {});
    const lastComment = one<Pick<CommentRow, 'body'>>(
      `SELECT body FROM comments WHERE task_id = ? AND kind = 'user' ORDER BY id DESC LIMIT 1`,
      task.id,
    );
    runner.recordReopen(task.id, body.reason ?? lastComment?.body ?? '');
  } else {
    // Undo on a finished task. Distinct from reopen, which sends work back to the
    // queue to be redone: this only takes back the approval, so the task lands in
    // review where its diff, its PR and Fix conflicts all still apply. The branch
    // outlived approval, so nothing has to be rebuilt for it to be workable.
    if (task.status !== 'done') throw new HttpError(400, 'only a finished task can be moved back to review');
    update('tasks', task.id, { status: 'review', hold_run: 1, updated_at: nowIso() });
    runner.activity(task.id, user.id, 'unapproved', {});
  }
  emitState();
  res.json({ ok: true });
});

// ---------- spec updates & folding ----------

tasksRouter.get('/tasks/:id/updates', (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const payload: TaskUpdate[] = taskUpdates.listUpdates(task.id);
  res.json(payload);
});

// Two calls, one route. The first drafts a rewritten spec and writes nothing; the
// second (save: true) is the human's approval and is what actually records a new
// version and folds the updates into it. Folding while a run is in flight is fine:
// the spec is the human's record, not the run's brief.
const foldBody = z.object({
  update_ids: idList.default([]),
  // The second call: the human approving the draft the first one proposed.
  save: z.coerce.boolean().default(false),
  description: z.string().default(''),
});

tasksRouter.post('/tasks/:id/fold-updates', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', parseParams(taskParams, req.params).id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);

  const body = parseBody(foldBody, req.body);
  const updateIds = body.update_ids;
  if (!updateIds.length) throw new HttpError(400, 'select at least one update to fold');

  if (body.save) {
    const version = fold.saveFold(task.id, updateIds, body.description, user.id);
    runner.activity(task.id, user.id, 'spec_folded', { version: version.version, update_count: updateIds.length });
    emitState();
    res.json({ version: version.version, description: version.description });
    return;
  }

  res.json(await fold.proposeFold(task.id, updateIds));
});
