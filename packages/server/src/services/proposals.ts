import { insert, many, one, update, transaction, parseJson } from '../db.js';
import type { TaskProposalRow, TaskRow } from '../db/rows.js';
import type { AcceptProposalBody, TaskProposal, TaskProposals } from '@friday/shared';
import { bus, emitState } from '../sse.js';
import { asRecord, HttpError, nowIso, str, truncate } from '../util.js';
import { createTask } from './tasks.js';
import { activity } from './runner/state.js';
import * as push from './push.js';
import { releaseBlockedRuns } from './runner/proposalPark.js';
import { comment } from './proposalRecord.js';

export { comment, record, recordCreated, recordFollowUp, resolveUmbrella } from './proposalRecord.js';

// docs/autopilot-plan.md, Chunk E: a task an agent drafted instead of doing.
// This module owns the table: parsing what a stage result proposes, recording
// it as siblings under one umbrella (creating the umbrella around a plain task
// on its first proposal), and the three ways a proposal ends - accepted through
// createTask() like every other path, rejected, or merged into the task that
// already covers it. Who decides (a person in the panel, or the counter agent
// on a task Autopilot drives) is proposalCounter.ts and routes/proposals.ts;
// both come back through the functions here, so there is one accept path.

/** At most this many proposals are read from one stage result. */
export const MAX_PER_RESULT = 6;
/** An umbrella holds at most this many tasks; beyond it proposals wait for a person. */
export const MAX_CHILDREN = 20;
export const MAX_TITLE = 200;
export const MAX_DESCRIPTION = 8_000;

// A dependency a proposal names, before it is resolved: another proposal of the
// same list by position, or an existing task by id.
export type ProposalRef = { index: number } | { task: number };

export interface ProposalDraft {
  title: string;
  description: string;
  depends_on: ProposalRef[];
  blocks_me: boolean;
}

/** The task ids or "proposal:<id>" entries a stored row waits on. */
export type StoredDep = number | string;

function refOf(raw: unknown): ProposalRef | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return { index: raw };
  if (typeof raw === 'string') {
    const m = /^(?:#|task:)(\d+)$/i.exec(raw.trim());
    if (m) return { task: Number(m[1]) };
  }
  return null;
}

/**
 * Reads a stage result's "proposals": an array of {title, description,
 * depends_on, blocks_me}. depends_on entries are a whole number (the position
 * of an EARLIER proposal in this same list, 0-based) or "#<task id>" for an
 * existing task. A row with no title is dropped, positions are re-indexed onto
 * the rows that survive, and at most MAX_PER_RESULT are kept. Undefined when the
 * result carried no usable list at all.
 */
export function proposalsFromMarker(raw: unknown): ProposalDraft[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const finalIndexOf = new Map<number, number>();
  const rows: { draft: ProposalDraft; rawDeps: unknown[] }[] = [];
  raw.forEach((item, i) => {
    if (rows.length >= MAX_PER_RESULT) return;
    const rec = asRecord(item);
    const title = str(rec.title).trim();
    if (!title) return;
    finalIndexOf.set(i, rows.length);
    rows.push({
      draft: {
        title: title.slice(0, MAX_TITLE),
        description: truncate(str(rec.description).trim(), MAX_DESCRIPTION),
        depends_on: [],
        blocks_me: rec.blocks_me === true,
      },
      rawDeps: Array.isArray(rec.depends_on) ? rec.depends_on : [],
    });
  });
  rows.forEach((row, i) => {
    for (const d of row.rawDeps) {
      const ref = refOf(d);
      if (!ref) continue;
      if ('index' in ref) {
        const j = finalIndexOf.get(ref.index);
        // Backward only: a self edge, a forward one, or one naming a dropped row
        // is never carried, so the batch is a DAG by construction.
        if (j == null || j >= i) continue;
        row.draft.depends_on.push({ index: j });
      } else {
        row.draft.depends_on.push(ref);
      }
    }
  });
  return rows.length ? rows.map(r => r.draft) : undefined;
}

export function toPublic(row: TaskProposalRow): TaskProposal {
  return {
    ...row,
    source: row.source === 'lead_spawn' || row.source === 'follow_up' ? row.source : 'stage',
    depends_on: parseJson<StoredDep[]>(row.depends_on, []),
    blocks_me: !!row.blocks_me,
    status: row.status === 'accepted' || row.status === 'rejected' || row.status === 'merged' ? row.status : 'pending',
    decided_via: row.decided_via === 'person' || row.decided_via === 'counter' ? row.decided_via : null,
  };
}

export function getRow(id: number): TaskProposalRow | null {
  return one<TaskProposalRow>('SELECT * FROM task_proposals WHERE id = ?', id);
}

export function childCount(umbrellaId: number): number {
  return one<{ n: number }>('SELECT COUNT(*) AS n FROM tasks WHERE parent_id = ?', umbrellaId)?.n ?? 0;
}

export function listFor(umbrellaId: number): TaskProposals {
  const rows = many<TaskProposalRow>(
    `SELECT * FROM task_proposals WHERE umbrella_id = ? AND source = 'stage' ORDER BY id`,
    umbrellaId,
  );
  return {
    umbrella_id: umbrellaId,
    proposals: rows.map(toPublic),
    children: childCount(umbrellaId),
    ceiling: MAX_CHILDREN,
  };
}

export function pendingCount(projectId: number): number {
  return (
    one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM task_proposals WHERE project_id = ? AND status = 'pending' AND source = 'stage'`,
      projectId,
    )?.n ?? 0
  );
}

function pendingRow(id: number): TaskProposalRow {
  const row = getRow(id);
  if (!row) throw new HttpError(404, 'proposal not found');
  if (row.status !== 'pending') throw new HttpError(409, `this proposal was already ${row.status}`);
  if (row.umbrella_id == null) throw new HttpError(409, 'this proposal has no feature to land under');
  return row;
}

// The task ids a proposal waits on once accepted: named tasks that still exist
// under the same umbrella, and in-batch proposals resolved to the task each one
// became. A batch-mate still pending must be settled first (its task does not
// exist yet); a rejected one simply drops the edge.
function resolveDeps(row: TaskProposalRow, override: number[] | undefined): number[] {
  const out: number[] = [];
  const add = (taskId: number) => {
    if (!out.includes(taskId)) out.push(taskId);
  };
  const stored = override ?? parseJson<StoredDep[]>(row.depends_on, []);
  for (const dep of stored) {
    if (typeof dep === 'number') {
      const t = one<Pick<TaskRow, 'id' | 'parent_id'>>(
        'SELECT id, parent_id FROM tasks WHERE id = ? AND project_id = ?',
        dep,
        row.project_id,
      );
      if (t && t.parent_id === row.umbrella_id && !(row.blocks_me && t.id === row.source_task_id)) add(t.id);
      continue;
    }
    const other = getRow(Number(dep.slice('proposal:'.length)));
    if (!other) continue;
    if (other.status === 'pending') throw new HttpError(409, `accept "${other.title}" first: this task waits for it`);
    if (other.status === 'accepted' && other.created_task_id != null) add(other.created_task_id);
    if (other.status === 'merged' && other.merged_into_task_id != null) add(other.merged_into_task_id);
  }
  return out;
}

export interface Actor {
  userId: number | null;
  via: 'person' | 'counter';
}

/**
 * Accepts a proposal: creates the task under the umbrella through createTask(),
 * marks it Ready, wires its dependency edges (and the proposer's own when it
 * blocks it), and records who decided. An umbrella already holding
 * MAX_CHILDREN tasks refuses.
 */
export function accept(id: number, actor: Actor, edits: AcceptProposalBody = {}): TaskProposal {
  const row = pendingRow(id);
  const umbrellaId = row.umbrella_id!;
  if (childCount(umbrellaId) >= MAX_CHILDREN) {
    throw new HttpError(409, `this feature already has ${MAX_CHILDREN} tasks, the most it may hold`);
  }
  const deps = resolveDeps(row, edits.depends_on);
  const title = (edits.title ?? row.title).trim();
  if (!title) throw new HttpError(400, 'title is empty');
  const description = edits.description ?? row.description;
  const now = nowIso();
  const created = transaction(() => {
    const t = createTask(row.project_id, actor.userId, { title, description, parent_id: umbrellaId }, 'proposal');
    update('tasks', t.id, { status: 'ready', updated_at: now });
    for (const d of deps) insert('task_deps', { task_id: t.id, depends_on_id: d, reason: 'proposal' });
    if (row.blocks_me) {
      insert('task_deps', { task_id: row.source_task_id, depends_on_id: t.id, reason: 'proposal' });
    }
    update('task_proposals', id, {
      status: 'accepted',
      created_task_id: t.id,
      title,
      description,
      depends_on: JSON.stringify(deps),
      decided_by: actor.userId,
      decided_via: actor.via,
      decided_at: now,
    });
    return t;
  });
  activity(umbrellaId, actor.userId, 'proposal_accepted', { proposal: id, task: created.id, title, via: actor.via });
  emitState({ project_id: row.project_id, task_id: umbrellaId });
  bus.emit('slots', { project_id: row.project_id });
  return toPublic(getRow(id)!);
}

/** Rejects a proposal; a run parked on it carries on. */
export function reject(id: number, actor: Actor, reason: string): TaskProposal {
  const row = pendingRow(id);
  update('task_proposals', id, {
    status: 'rejected',
    reason: reason.trim(),
    decided_by: actor.userId,
    decided_via: actor.via,
    decided_at: nowIso(),
  });
  activity(row.umbrella_id!, actor.userId, 'proposal_rejected', { proposal: id, title: row.title, via: actor.via });
  emitState({ project_id: row.project_id, task_id: row.umbrella_id! });
  releaseBlockedRuns(row.project_id);
  return toPublic(getRow(id)!);
}

/**
 * Folds a duplicate into the task that already covers it: the proposal is
 * closed as merged and its title and description are left on that task as a
 * comment, so nothing the proposer said is lost.
 */
export function mergeInto(id: number, targetTaskId: number, actor: Actor, reason: string): TaskProposal {
  const row = pendingRow(id);
  const target = one<Pick<TaskRow, 'id' | 'parent_id'>>(
    'SELECT id, parent_id FROM tasks WHERE id = ? AND project_id = ?',
    targetTaskId,
    row.project_id,
  );
  if (!target || (target.parent_id !== row.umbrella_id && target.id !== row.umbrella_id)) {
    throw new HttpError(400, 'a proposal can only be merged into a task of the same feature');
  }
  update('task_proposals', id, {
    status: 'merged',
    merged_into_task_id: target.id,
    reason: reason.trim(),
    decided_by: actor.userId,
    decided_via: actor.via,
    decided_at: nowIso(),
  });
  comment(
    target.id,
    `Stage "${row.source_stage_id}" of #${row.source_task_id} proposed this again as a new task, so it was folded in here instead:\n\n**${row.title}**\n${row.description}`.trim(),
  );
  activity(row.umbrella_id!, actor.userId, 'proposal_merged', {
    proposal: id,
    into: target.id,
    title: row.title,
    via: actor.via,
  });
  emitState({ project_id: row.project_id, task_id: row.umbrella_id! });
  releaseBlockedRuns(row.project_id);
  return toPublic(getRow(id)!);
}

/** Tells the project's people that proposals wait for them, once per batch. */
export function notifyPending(projectId: number, taskId: number, rows: TaskProposalRow[]): void {
  const title = one<Pick<TaskRow, 'title'>>('SELECT title FROM tasks WHERE id = ?', taskId)?.title ?? '';
  const umbrellaId = rows[0]?.umbrella_id ?? taskId;
  push.notifyProject(projectId, {
    title: `Friday proposed ${rows.length} task${rows.length === 1 ? '' : 's'} · #${taskId} ${truncate(title, 40)}`,
    body: rows.map(p => p.title).join('\n'),
    url: `/projects/${projectId}/board?task=${umbrellaId}`,
    tag: `proposals-${umbrellaId}`,
  });
}
