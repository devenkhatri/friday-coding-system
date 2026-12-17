import { Router } from 'express';
import { one } from '../db.js';
import { requireProject, type AuthedRequest } from '../auth.js';
import type { TaskRow } from '../db/rows.js';
import * as proposals from '../services/proposals.js';
import { HttpError } from '../util.js';
import { id as idSchema, idList, nonEmptyString, parseBody, parseParams, z } from '../validate.js';
import type { TaskProposal, TaskProposals } from '@friday/shared';

// docs/autopilot-plan.md, Chunk E2: the proposed tasks of a feature - list them,
// accept one (optionally with edits), reject one with a reason. The route
// parses, checks the person may act on the project, and calls the service.

export const proposalsRouter = Router();

const taskParams = z.object({ id: idSchema });
const proposalParams = taskParams.extend({ pid: idSchema });

const acceptBody = z.object({
  title: nonEmptyString().optional(),
  description: z.string().optional(),
  depends_on: idList.optional(),
});
const rejectBody = z.object({ reason: z.string().default('') });

function taskOf(user: AuthedRequest['user'], id: number): TaskRow {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  return task;
}

// A proposal must belong to the umbrella the URL names.
function ownedProposal(task: TaskRow, pid: number): void {
  const row = proposals.getRow(pid);
  if (!row || row.umbrella_id !== task.id) throw new HttpError(404, 'proposal not found');
}

proposalsRouter.get('/tasks/:id/proposals', (req, res) => {
  const task = taskOf((req as AuthedRequest).user, parseParams(taskParams, req.params).id);
  const payload: TaskProposals = proposals.listFor(task.id);
  res.json(payload);
});

proposalsRouter.post('/tasks/:id/proposals/:pid/accept', (req, res) => {
  const { id, pid } = parseParams(proposalParams, req.params);
  const task = taskOf((req as AuthedRequest).user, id);
  ownedProposal(task, pid);
  const body = parseBody(acceptBody, req.body ?? {});
  const payload: TaskProposal = proposals.accept(pid, { userId: (req as AuthedRequest).user.id, via: 'person' }, body);
  res.json(payload);
});

proposalsRouter.post('/tasks/:id/proposals/:pid/reject', (req, res) => {
  const { id, pid } = parseParams(proposalParams, req.params);
  const task = taskOf((req as AuthedRequest).user, id);
  ownedProposal(task, pid);
  const { reason } = parseBody(rejectBody, req.body ?? {});
  const payload: TaskProposal = proposals.reject(
    pid,
    { userId: (req as AuthedRequest).user.id, via: 'person' },
    reason,
  );
  res.json(payload);
});
