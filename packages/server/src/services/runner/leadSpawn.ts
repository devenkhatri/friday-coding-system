import { insert, one, transaction, update } from '../../db.js';
import type { ProjectRow, TaskRow } from '../../db/rows.js';
import { bus, emitState } from '../../sse.js';
import { asRecord, nowIso, str } from '../../util.js';
import { createTask, displayId, taskNumber } from '../tasks.js';
import { recordCreated } from '../proposals.js';
import { emitRunEvent } from './events.js';
import { forgetRun } from './live.js';
import { getStages, saveStages, type RunRow, type SubtaskProposal } from './state.js';

// docs/product-tasks-plan.md, Phase 5c: a project-scope stage's own
// FRIDAY_STAGE_RESULT may propose breaking the task down into subtasks
// instead of (or as well as) naming repositories to fan out to - the audit
// found too many gaps for one change. Split out of stage.ts and lifecycle.ts,
// both already past the house file-size limit, so the marker parsing and the
// lead's own conclusion for this path live in one small, purpose-built module
// rather than growing either further.

// Parses a project-scope stage's "subtasks" field: an array of
// {title, description, depends_on} rows, depends_on being 0-based indices
// into this same raw array. A row with no usable title is dropped, and
// depends_on is re-indexed onto the rows that survive that drop - the same
// two-pass shape planMode.ts's breakdown() uses for its own proposed tasks,
// and the same backward-only rule routes/tasks.ts's batch route applies to a
// whiteboard breakdown's edges. Returns undefined when the marker carried no
// "subtasks" array at all, which is different from an empty array: a stage
// that explicitly proposed none behaves exactly as one that never mentioned
// the field (stage.ts falls back to reading "repos" instead).
export function subtasksFromMarker(raw: unknown): SubtaskProposal[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const finalIndexOf = new Map<number, number>();
  const rawDependsOn: unknown[] = [];
  const rows: SubtaskProposal[] = [];
  raw.forEach((item, i) => {
    const rec = asRecord(item);
    const title = str(rec.title).trim();
    if (!title) return; // an empty title is skipped, not created as a nameless task
    finalIndexOf.set(i, rows.length);
    rawDependsOn.push(rec.depends_on);
    rows.push({ title, description: str(rec.description).trim(), depends_on: [] });
  });
  rows.forEach((row, i) => {
    const dependsRaw = Array.isArray(rawDependsOn[i]) ? (rawDependsOn[i] as unknown[]) : [];
    for (const d of dependsRaw) {
      const j = finalIndexOf.get(Number(d));
      // Backward-only: a self edge (j === i), a forward one (j >= i), or one
      // naming a row that was dropped above (finalIndexOf has nothing for it)
      // is never carried - the same rule that makes the whiteboard batch
      // route's own depends_on a DAG by construction rather than something
      // that needs a cycle check.
      if (j == null || j >= i || row.depends_on.includes(j)) continue;
      row.depends_on.push(j);
    }
  });
  return rows;
}

// Creates the task's subtasks - turning it into an umbrella db/migrations.ts's
// 0044 triggers now derive its status from - wires their depends_on edges,
// marks every stage of the lead after stageIndex done, and concludes the lead
// itself. concludeLead (lead.ts) calls finalize.ts's concludeTask, which is
// for a run that has a PR to report; a lead that hands its task to subtasks
// instead of a fan-out never has one, so this is the plain path instead: mark
// the lead done, post one comment naming the subtasks, and say so on the
// transcript, without the follow-up/learning/notification tail a real
// conclusion gets.
export function spawnSubtasksAndConclude(lead: RunRow, stageIndex: number, proposals: SubtaskProposal[]): void {
  const now = nowIso();
  const project = one<Pick<ProjectRow, 'prefix'>>('SELECT prefix FROM projects WHERE id = ?', lead.project_id);
  const task = one<Pick<TaskRow, 'title'>>('SELECT title FROM tasks WHERE id = ?', lead.task_id);

  const created = transaction(() => {
    // One creation path for every subtask, whether it came from a person's
    // "Add subtask" or from here: createTask (services/tasks.ts) validates
    // the shape, records the spec version and the activity trail, and wires
    // repositories/labels if the stage ever names any (it never does here -
    // each child scopes its own repositories the same way its parent did).
    const rows = proposals.map(p =>
      createTask(
        lead.project_id,
        lead.started_by,
        { title: p.title, description: p.description, parent_id: lead.task_id },
        'scope_stage',
      ),
    );
    // Every child starts ready, not the ordinary backlog a hand-typed subtask
    // gets: the scope stage already did the scoping a person would otherwise
    // promote each one out of backlog for, and it is what lets 0044's
    // triggers read the umbrella itself as ready the instant its children
    // are, so auto-run can pick them up in dependency order without anyone
    // touching the board.
    for (const t of rows) update('tasks', t.id, { status: 'ready', updated_at: now });
    proposals.forEach((p, i) => {
      for (const j of p.depends_on) {
        insert('task_deps', { task_id: rows[i].id, depends_on_id: rows[j].id, reason: 'plan' });
      }
    });
    // One record of every task an agent drafted (docs/autopilot-plan.md, Chunk E1):
    // these were created without a confirmation, so they are recorded as accepted.
    recordCreated(
      lead,
      getStages(lead)[stageIndex]?.id ?? '',
      rows.map((t, i) => ({
        id: t.id,
        title: t.title,
        description: proposals[i].description,
        depends_on: proposals[i].depends_on.map(j => rows[j].id),
      })),
    );
    return rows;
  });

  const stages = getStages(lead);
  const summary = `Handed to ${created.length} subtasks`;
  for (let k = stageIndex + 1; k < stages.length; k++) stages[k] = { ...stages[k], status: 'done', summary };
  saveStages(lead.id, stages);

  const lines = created.map(
    t => `- ${displayId(project?.prefix ?? null, taskNumber(lead.project_id, t.id))} ${t.title}`,
  );
  insert('comments', {
    task_id: lead.task_id,
    kind: 'friday',
    user_id: null,
    body: `This task was handed to ${created.length} subtask${created.length === 1 ? '' : 's'}:\n${lines.join('\n')}`,
    created_at: now,
  });

  forgetRun(lead.id);
  update('runs', lead.id, { status: 'done', finished_at: now });
  // task_title and started_by so a listener that only hears the stream - the voice
  // assistant's proactive announcer - can name the ticket and tell whether the
  // person it is talking to is the one who started it, the same as finalize.ts's
  // own run_done (this run never has a pr_url of its own to report).
  emitRunEvent(lead, { type: 'run_done', task_title: task?.title ?? null, started_by: lead.started_by });
  bus.emit('slots', { project_id: lead.project_id }); // frees the lead's own slot and wakes the scheduler for the new children
  emitState({ project_id: lead.project_id, task_id: lead.task_id });
}
