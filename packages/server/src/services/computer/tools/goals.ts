import { z } from '../../../validate.js';
import * as goals from '../../goals.js';
import { register } from '../registry.js';

export function registerGoalTools(): void {
  register({
    name: 'goals.update',
    description:
      "Record progress on one of the person's goals: set its next action, add notes, or change its status. Use it when this job finished something a goal was waiting on.",
    risk: 'medium',
    input: z.object({
      goal_id: z.number().int().positive(),
      next_action: z.string().max(400).optional(),
      notes: z.string().max(2000).optional(),
      status: z.enum(['active', 'paused', 'done']).optional(),
    }),
    run: ({ goal_id, next_action, notes, status }, job) => {
      const g = goals.update(job.userId, goal_id, { next_action, notes, status });
      return Promise.resolve({ text: `Goal #${g.id} updated.` });
    },
  });
}
