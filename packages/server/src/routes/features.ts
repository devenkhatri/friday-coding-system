import { Router } from 'express';
import { one } from '../db.js';
import { requireProject, type AuthedRequest } from '../auth.js';
import type { DecisionRow, TaskRow } from '../db/rows.js';
import { featureDetail } from '../services/feature.js';
import { reopenDecision } from '../services/autopilotReopen.js';
import { HttpError } from '../util.js';
import { id as idSchema, parseParams, z } from '../validate.js';
import type { FeatureDetail } from '@friday/shared';

// docs/autopilot-plan.md, Chunk G: the feature page's read (the plan, the tasks in
// order, every decision, the spend) and taking a decision back. The route parses,
// checks the person may act on the project, and calls the service.

export const featuresRouter = Router();

const taskParams = z.object({ id: idSchema });
const decisionParams = taskParams.extend({ did: idSchema });

function taskOf(user: AuthedRequest['user'], id: number): TaskRow {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  return task;
}

featuresRouter.get('/tasks/:id/feature', (req, res) => {
  const task = taskOf((req as AuthedRequest).user, parseParams(taskParams, req.params).id);
  const payload: FeatureDetail = featureDetail(task.id);
  res.json(payload);
});

// The decision must belong to the task the URL names, or to one of the children
// when it names a feature: the feature page lists every decision under it.
featuresRouter.post('/tasks/:id/decisions/:did/reopen', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id, did } = parseParams(decisionParams, req.params);
  const task = taskOf(user, id);
  const decision = one<Pick<DecisionRow, 'task_id'>>('SELECT task_id FROM decisions WHERE id = ?', did);
  const owner = decision
    ? one<Pick<TaskRow, 'id' | 'parent_id'>>('SELECT id, parent_id FROM tasks WHERE id = ?', decision.task_id)
    : null;
  if (!decision || !owner || (owner.id !== task.id && owner.parent_id !== task.id)) {
    throw new HttpError(404, 'decision not found');
  }
  await reopenDecision(did, user.id);
  res.json({ ok: true });
});
