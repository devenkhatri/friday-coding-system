import fs from 'node:fs';
import path from 'node:path';
import { many, one, insert, update, parseJson } from '../../db.js';
import { targetOf } from '../workflowTarget.js';
import type { ProjectRow, WorkflowRow, LabelRow } from '../../db/rows.js';
import * as attachments from '../attachments.js';
import * as docs from '../docs.js';
import { defaultWorkflowId } from '../tasks.js';
import { RUNS_DIR, projectDir } from '../../env.js';
import { runClaude } from '../claude.js';
import { runAs } from '../builtinAgents.js';
import * as mcpService from '../mcp.js';
import { emitState } from '../../sse.js';
import { errorMessage, HttpError, nowIso, parseMarker, truncate } from '../../util.js';
import { log } from '../../log.js';
import { asEffortLevel } from '../effortLevel.js';
import { improvePrompt, type DraftRepo } from './prompt.js';
import {
  IMPROVE_MARKER,
  PRIORITIES,
  MAX_DRAFT_CHARS,
  MAX_TITLE_CHARS,
  MAX_EFFORT_REASON_CHARS,
  MAX_DESCRIPTION_CHARS,
  MAX_FEEDBACK_CHARS,
  MAX_RUNNING_DRAFTS,
  type Draft,
  type DraftInput,
} from './types.js';
import { activeDrafts, lastEvents, getDraft, publicDraft, emitDraftEvent, type PublicAiDraft } from './store.js';

export type { Draft, DraftInput } from './types.js';
export * from './store.js';

// "Generate with AI" / "Improve with AI" on the new-task form. A human writes a
// rough line of intent; a cheap single-turn agent rereads it against the
// project (repos, workflows, labels) and hands back a whole draft: sharper
// title, a description an agent can execute as a spec, and the routing
// dropdowns filled in.
//
// It only ever proposes. Nothing lands on the board until the human reviews the draft
// in the form and presses Create.
//
// The agent runs detached, the same way a plan-mode turn does: the POST records a
// task_drafts row and returns straight away, so the browser is never blocked. The row
// is what the board renders (running / ready / error), which is also what makes a
// draft survive a reload - the work lives on the server, not in an open request. Live
// activity still streams on the SSE bus, now keyed by the draft's id. store.ts holds
// that read side (the row shape, the listings, the event bus); this file is the write
// side: starting a draft, running its agent, and what happens with the answer.

function idOrNull(raw: unknown): number | null {
  const n = Number(raw);
  return raw === null || raw === undefined || raw === '' || !Number.isFinite(n) ? null : n;
}

function normalize(input: DraftInput): Draft {
  // Accept repo_ids (array) or legacy repo_id (scalar) for backward compat.
  let repoIds: number[] = [];
  if (Array.isArray(input.repo_ids)) {
    repoIds = input.repo_ids.map(Number).filter(Number.isFinite);
  } else if (input.repo_id != null && input.repo_id !== '') {
    const n = Number(input.repo_id);
    if (Number.isFinite(n)) repoIds = [n];
  }
  return {
    title: truncate((typeof input.title === 'string' ? input.title : '').trim(), MAX_DRAFT_CHARS),
    description: truncate((typeof input.description === 'string' ? input.description : '').trim(), MAX_DRAFT_CHARS),
    priority: PRIORITIES.includes(String(input.priority)) ? String(input.priority) : 'P2',
    workflow_id: idOrNull(input.workflow_id),
    repo_ids: repoIds,
    label_ids: Array.isArray(input.label_ids) ? input.label_ids.map(Number).filter(Number.isFinite) : [],
    effort_level: asEffortLevel(input.effort_level),
    effort_reason: truncate(
      (typeof input.effort_reason === 'string' ? input.effort_reason : '').trim(),
      MAX_EFFORT_REASON_CHARS,
    ),
  };
}

function normalizeFeedback(input: DraftInput): string {
  return truncate((typeof input.feedback === 'string' ? input.feedback : '').trim(), MAX_FEEDBACK_CHARS);
}

// Records the draft and hands the id back immediately; the agent runs detached, so the
// browser is free to reload, open another form, or walk away while it works.
export function startDraft(
  projectId: number,
  userId: number | null,
  input: DraftInput,
  bucket?: string | null,
): PublicAiDraft {
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId);
  if (!project) throw new HttpError(404, 'project not found');

  const draft = normalize(input);
  const feedback = normalizeFeedback(input);
  // Nothing to work from is a user error, not an agent one; say so before spending a turn.
  if (!draft.title && !draft.description) throw new HttpError(400, 'write a title or a description first');

  const cwd = projectDir(project);
  if (!fs.existsSync(cwd)) throw new HttpError(400, `the project folder ${cwd} is missing`);

  const running = one<{ c: number }>(
    `SELECT COUNT(*) c FROM task_drafts WHERE project_id = ? AND status = 'running'`,
    projectId,
  )!.c;
  if (running >= MAX_RUNNING_DRAFTS) {
    throw new HttpError(
      400,
      `${MAX_RUNNING_DRAFTS} drafts are already being written; review one before starting another`,
    );
  }

  const now = nowIso();
  const id = insert('task_drafts', {
    project_id: projectId,
    status: 'running',
    from_scratch: input.from_scratch ? 1 : 0,
    input: JSON.stringify(draft),
    draft: null,
    error: null,
    cost_usd: 0,
    created_by: userId,
    attachment_bucket: bucket ?? null,
    created_at: now,
    updated_at: now,
  });
  emitState({ project_id: projectId });

  runDraft(id, project, cwd, draft, bucket ?? null, feedback).catch(err => failDraft(id, errorMessage(err)));
  return publicDraft(getDraft(id)!);
}

async function runDraft(
  id: number,
  project: ProjectRow,
  cwd: string,
  draft: Draft,
  bucket: string | null,
  feedback: string,
): Promise<void> {
  const projectId = project.id;
  const repos = many<DraftRepo>(
    'SELECT id, name, role, is_reference FROM repos WHERE project_id = ? ORDER BY id',
    projectId,
  );
  // The Video workflow is started from the Videos tab, so a drafted ticket never picks it.
  const workflows = many<Pick<WorkflowRow, 'id' | 'name' | 'description' | 'definition'>>(
    'SELECT id, name, description, definition FROM workflows WHERE project_id = ? ORDER BY name',
    projectId,
  )
    .filter(w => targetOf(parseJson<{ target?: unknown } | null>(w.definition, null)) === 'code')
    .map(({ definition: _definition, ...w }) => w);
  const labels = many<Pick<LabelRow, 'id' | 'name'>>(
    'SELECT id, name FROM labels WHERE project_id = ? ORDER BY name',
    projectId,
  );

  // Anything attached to the form before Create was pressed. The files are copied
  // where the agent can open them and named in the prompt, so a screenshot of the
  // bug is part of what the ticket gets written from.
  const staged = attachments.stage(
    bucket ? attachments.listBucket(bucket) : [],
    path.join(RUNS_DIR, `task-draft-${id}-files`),
  );

  let resume: string | null = null;
  // A ticket that names something a connected tool holds - a Linear issue,
  // a support ticket - is drafted from that thing, not from the name alone.
  const tools = mcpService.forRun(projectId);
  // Documents the draft names with @doc:<slug>, staged beside the attached files.
  const docsSection = docs.promptSection(
    docs.stage(
      docs.resolve(projectId, [draft.title, draft.description]),
      path.join(RUNS_DIR, `task-draft-${id}-files`, 'docs'),
    ),
  );
  let prompt = [
    improvePrompt(
      project,
      draft,
      { repos, workflows, labels, defaultWorkflowId: defaultWorkflowId(projectId) },
      feedback || undefined,
    ),
    attachments.promptSection(staged),
    docsSection,
    tools?.prompt ?? '',
  ]
    .filter(Boolean)
    .join('\n\n');
  let res;
  // A staged screenshot spends a turn just reading the image, then several more
  // hunting the repo for the screen it shows before there is anything to write the
  // ticket from - real transcripts land right at the old 10-turn ceiling, one of
  // them a turn over it. Rather than raise the ceiling (which only moves where the
  // same shape of prompt lands next), resume the same session on the exact turn
  // budget used everywhere else in Friday for a stage that ran out of turns mid-work
  // (see runner.ts's maxTurnResumes): it is not the agent failing, so it should not
  // read to the human as one.
  const agent = runAs('task_draft');
  for (let maxTurnResumes = 0; ; maxTurnResumes++) {
    const handle = runClaude({
      cwd,
      outFile: path.join(RUNS_DIR, `task-draft-${id}.jsonl`),
      prompt,
      resume,
      model: agent.model,
      effort: agent.effort,
      permissionMode: 'default',
      allowedTools: ['Read', 'Glob', 'Grep'],
      maxTurns: 10,
      timeoutMs: 3 * 60 * 1000,
      mcp: tools?.mcp,
      onEvent: e => emitDraftEvent(id, projectId, e),
    });
    activeDrafts.set(id, handle.cancel);
    res = await handle.promise;
    activeDrafts.delete(id);

    // Dismissed while it ran: the human is no longer waiting on this one.
    if (!getDraft(id)) {
      lastEvents.delete(id);
      return;
    }

    if (!res.ok && res.terminalReason === 'max_turns' && res.sessionId && maxTurnResumes < 3) {
      resume = res.sessionId;
      prompt =
        'The previous attempt stopped because it reached its turn budget, not because it failed. Continue from exactly where you left off and finish the draft, ending with the FRIDAY_TASK_DRAFT marker as instructed.';
      continue;
    }
    break;
  }
  if (!res.ok) return failDraft(id, `the editor failed: ${truncate(res.error ?? 'unknown failure', 300)}`);

  const parsed = parseMarker(res.resultText, IMPROVE_MARKER) as Record<string, unknown> | null;
  if (!parsed) return failDraft(id, 'the editor returned no usable draft; nothing was changed');

  // Every field falls back to what the human already had, so a partial answer can
  // only ever improve the form, never blank it out.
  const wid = idOrNull(parsed.workflow_id);
  const repoIdSet = new Set(repos.map(r => r.id));
  const proposedLabels = Array.isArray(parsed.label_ids) ? parsed.label_ids.map(Number) : draft.label_ids;
  const labelIds = new Set(labels.map(l => l.id));

  // The model's own workflow pick stands. A "touches" answer naming more
  // than one role used to move the draft onto the "Cross-repo change"
  // builtin (docs/product-tasks-plan.md, Phase 3c); that builtin retired into
  // Feature, whose plan stage names the repositories itself
  // (docs/workflow-simplification-plan.md, Phase 2), so the roles are only
  // shown on the draft now, never used to pick a workflow.
  const workflowId = workflows.some(w => w.id === wid) ? wid : null;

  const proposal: Draft = {
    // Clipped plainly, not with truncate(): these land in form fields a human
    // edits, and a "...[truncated]" tail is transcript furniture, not ticket text.
    title: (typeof parsed.title === 'string' ? parsed.title : '').trim().slice(0, MAX_TITLE_CHARS) || draft.title,
    description:
      (typeof parsed.description === 'string' ? parsed.description : '').trim().slice(0, MAX_DESCRIPTION_CHARS) ||
      draft.description,
    priority: PRIORITIES.includes(String(parsed.priority)) ? String(parsed.priority) : draft.priority,
    workflow_id: workflowId,
    // Never the model's guess: which repositories a change touches is decided
    // at run time (docs/product-tasks-plan.md, "The principle"), not by the
    // drafter. Only an explicit repo_id/repo_ids the caller already passed in
    // survives, exactly as normalize() read it - an explicit override, never
    // something inferred from the ticket text.
    repo_ids: draft.repo_ids.filter(rid => repoIdSet.has(rid)),
    label_ids: [...new Set(proposedLabels)].filter(lid => labelIds.has(lid)),
    // An answer that names no level, or a level that is not one of the three,
    // leaves the form on whatever it already held (standard, unless a person
    // had already picked something) rather than blanking the chip.
    effort_level: asEffortLevel(parsed.effort_level, draft.effort_level),
    effort_reason:
      truncate(
        (typeof parsed.effort_reason === 'string' ? parsed.effort_reason : '').trim(),
        MAX_EFFORT_REASON_CHARS,
      ) || draft.effort_reason,
  };

  lastEvents.delete(id);
  update('task_drafts', id, {
    status: 'ready',
    draft: JSON.stringify(proposal),
    cost_usd: res.costUsd ?? 0,
    updated_at: nowIso(),
  });
  // A dedicated event (rather than only the generic 'state' refetch below) so a
  // listener that only cares about this one draft - the voice assistant's proactive
  // announcer - can tell it is done and what to call it without a round trip.
  emitDraftEvent(id, projectId, { type: 'ready', title: proposal.title });
  emitState({ project_id: project.id });
}

// A failed draft stays on the board rather than vanishing: the human's own words are
// still in the row, so reopening it hands them back the form they started from.
function failDraft(id: number, message: string): void {
  activeDrafts.delete(id);
  const row = getDraft(id);
  if (!row) return;
  lastEvents.delete(id);
  update('task_drafts', id, { status: 'error', error: truncate(message, 500), updated_at: nowIso() });
  emitState({ project_id: row.project_id });
}

// On boot: a draft left 'running' by a crash cannot be reattached (the child is gone).
export function recoverOrphanDrafts(): void {
  const orphans = many<{ id: number }>(`SELECT id FROM task_drafts WHERE status = 'running'`);
  for (const d of orphans) {
    update('task_drafts', d.id, { status: 'error', error: 'interrupted by a server restart', updated_at: nowIso() });
  }
  if (orphans.length) log.info(`Recovered ${orphans.length} interrupted task draft(s) from a previous session.`);
}
