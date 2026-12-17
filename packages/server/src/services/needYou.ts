import { many } from '../db.js';
import type { TaskProposalRow, TaskRow } from '../db/rows.js';
import type { NeedYou, NeedYouItem } from '@friday/shared';
import { truncate } from '../util.js';
import { OPEN_QUESTION_SQL } from './runner/questions.js';
import { autoStartHolds } from './autopilotBreaker.js';

// The exceptions queue (docs/autopilot-plan.md, Chunk G2): the tasks Autopilot
// could not carry on by itself, in one list, so a person who walked away comes
// back to "N need you" instead of hunting through the board. Four things put a
// task here, and each is something Autopilot already records:
//
//   - a gate, question or check the counter agent parked (an open question with a
//     settled `park` decision),
//   - a finished task the merge agent left in Review (its latest merge decision
//     is a park),
//   - a task an agent proposed that nobody has accepted, on the feature it
//     belongs to,
//   - a Ready task held back because its feature spent a turn or hour cap.
//
// A task appears once, under the first reason found, in that order: what a
// person can act on soonest comes first. Computed on read, so nothing here can
// drift from the rows it summarises.

const WHY_MAX = 200;

function add(out: Record<string, NeedYouItem>, taskId: number, kind: NeedYouItem['kind'], why: string): void {
  const key = String(taskId);
  if (out[key]) return;
  out[key] = { kind, why: truncate(why.replace(/\s+/g, ' ').trim(), WHY_MAX) };
}

export function needYou(projectId: number, tasks: Pick<TaskRow, 'id' | 'status' | 'parent_id'>[]): NeedYou {
  const out: Record<string, NeedYouItem> = {};

  const parked = many<{ task_id: number; reasoning: string }>(
    `SELECT q.task_id, d.reasoning
       FROM questions q
       JOIN tasks t ON t.id = q.task_id
       JOIN decisions d ON d.question_id = q.id AND d.verdict = 'park'
      WHERE t.project_id = ? AND ${OPEN_QUESTION_SQL}
      ORDER BY d.id`,
    projectId,
  );
  for (const p of parked) add(out, p.task_id, 'decision', `Parked: ${p.reasoning || 'Autopilot could not decide'}`);

  // The merge agent's latest word on a task still sitting in Review.
  const mergeParks = many<{ task_id: number; reasoning: string }>(
    `SELECT d.task_id, d.reasoning
       FROM decisions d
       JOIN tasks t ON t.id = d.task_id
      WHERE t.project_id = ? AND t.status = 'review' AND d.kind = 'merge' AND d.verdict = 'park'
        AND d.id = (SELECT MAX(d2.id) FROM decisions d2 WHERE d2.task_id = d.task_id AND d2.kind = 'merge')
      ORDER BY d.id`,
    projectId,
  );
  for (const p of mergeParks) add(out, p.task_id, 'decision', `Not merged: ${p.reasoning || 'left for a person'}`);

  const proposals = many<Pick<TaskProposalRow, 'umbrella_id' | 'source_task_id' | 'title'>>(
    `SELECT umbrella_id, source_task_id, title FROM task_proposals
      WHERE project_id = ? AND status = 'pending' AND source = 'stage' ORDER BY id`,
    projectId,
  );
  for (const p of proposals) add(out, p.umbrella_id ?? p.source_task_id, 'proposal', `Proposed task: ${p.title}`);

  for (const [taskId, why] of Object.entries(autoStartHolds(tasks))) add(out, Number(taskId), 'budget', why);

  return { count: Object.keys(out).length, tasks: out };
}
