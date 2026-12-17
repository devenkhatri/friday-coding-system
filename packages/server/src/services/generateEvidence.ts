import { one, insert } from '../db.js';
import type { TaskRow } from '../db/rows.js';
import * as runner from './runner.js';
import * as reverify from './reverify.js';
import * as evidence from './evidence.js';
import { bus, emitState, taskScope } from '../sse.js';
import { HttpError, nowIso } from '../util.js';
import type { GenerateEvidenceResult } from '@friday/shared';

// "Generate evidence": one button on a finished task that comes back with a new
// evidence set on it.
//
// Two mechanisms sit behind it, and which one runs is not a choice a person
// should have to make. A branch that already carries flows of its own under
// e2e/friday/ needs no agent at all - services/reverify.ts records them again
// against the build as it stands, in a minute or two. A branch that never got
// as far as a "Verify" stage has nothing to re-run, which is exactly the case
// re-verify has nothing to run; there, an agent writes the first flow and records it
// (runner/evidenceRun.ts). Both paths land the result the same way, as evidence
// sets on the ticket, and both refuse for the same reasons in the same words, and both work the product's recipe out when the project has none.
//
// "Of its own" is what makes the question answerable in a repository that has
// collected a flow per task: flows earlier tasks left behind are not this one's
// to re-record, so a branch that added none gets the agent (reverify.hasFlows).
//
// One at a time, and never beside a live run: all three would be driving the
// same worktree.

const say = (taskId: number, body: string) => {
  insert('comments', { task_id: taskId, kind: 'friday', user_id: null, body, created_at: nowIso() });
  emitState(taskScope(taskId));
};

// A task that is finished (or waiting on a reviewer) has to read that way again
// once the recording ends, rather than being dropped back into the queue by the
// ordinary end-of-run rules - see runs.resume_status. Any other status is left
// to those rules, exactly as a rerun would be.
const resumeStatusFor = (status: string): string | null => (status === 'done' || status === 'review' ? status : null);

// Said the same way whether the task never ran at all or its branch has since
// been deleted: either way there is no work on disk to point a recording at,
// and running the task is the way out of both. The wording is re-verify's, so
// the two buttons refuse the same case in the same words.
const NOTHING_TO_RECORD =
  'the branch this task worked on is gone, so there is nothing to record evidence against; rerun the task instead';

export async function request(taskId: number, userId: number | null): Promise<GenerateEvidenceResult> {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) throw new HttpError(404, 'task not found');
  if (runner.getActiveRun(taskId)) throw new HttpError(400, 'a run is in progress; generate evidence once it finishes');
  if (reverify.status(taskId).running) throw new HttpError(400, 'evidence is being recorded for this task right now');
  // A task Friday never worked on has no branch to record anything against.
  if (!one('SELECT id FROM runs WHERE task_id = ? AND repo_id IS NOT NULL AND worktree IS NOT NULL LIMIT 1', taskId))
    throw new HttpError(400, NOTHING_TO_RECORD);
  // No recipe check here: both mechanisms work the product's recipe out
  // themselves when the project has none (services/verificationDiscovery), and
  // a stuck discovery says so in the ticket's comments.
  const last = await runner.ensureTaskWorktree(taskId);
  if (!last) throw new HttpError(400, NOTHING_TO_RECORD);

  if (reverify.hasFlows(last.worktree, last.base_branch)) {
    await reverify.request(taskId, userId);
    return { mode: 'reverify', run_id: null };
  }
  const runId = runner.startEvidenceRun(task, last, userId, resumeStatusFor(task.status));
  pending.set(runId, taskId);
  return { mode: 'record', run_id: runId };
}

// ---------- reporting a recording that produced nothing ----------
//
// A failed or canceled agent run already comments on the ticket
// (runner/lifecycle.ts). The gap is the run that ends `done` having attached no
// evidence at all - the agent gave up on the flow and said so in its stage
// result, which is a summary buried in the run rather than an answer to the
// button. So the runs started here are remembered, and one that finishes with
// nothing to show says so.

const pending = new Map<number, number>();

const onRunEvent = (p: { run_id: number; event: { type?: unknown } }) => {
  const taskId = pending.get(p.run_id);
  if (taskId == null) return;
  const type = p.event?.type;
  if (type !== 'run_done' && type !== 'run_failed' && type !== 'run_canceled') return;
  pending.delete(p.run_id);
  if (type !== 'run_done') return; // already commented on by the runner
  if (evidence.listSets(taskId).some(s => s.run_id === p.run_id)) return;
  say(
    taskId,
    'Generating evidence finished without recording a flow. The run summary on the task says what the agent got stuck on.',
  );
};

export function listen(): void {
  bus.on('run_event', onRunEvent);
}

export function stopListening(): void {
  bus.off('run_event', onRunEvent);
  pending.clear();
}
