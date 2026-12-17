import { one, insert } from '../db.js';
import type { TaskRow, CommentRow } from '../db/rows.js';
import * as runner from './runner.js';
import * as discussion from './discussion.js';
import * as taskUpdates from './taskUpdates.js';
import { emitState } from '../sse.js';
import { HttpError, nowIso } from '../util.js';

// Adding a comment to a task's thread. Shared by the comment route and the box's
// "ask" and "note" modes (services/taskChat.ts), so both file a comment through
// exactly one path: recorded, optionally filed as a ticket update, and - when
// addressed "@friday ..." - handed to the read-only discussion agent.

export interface AddCommentOpts {
  // Also file what was said as a ticket update, while a run is going.
  alsoUpdate?: boolean;
}

export interface AddCommentResult extends CommentRow {
  addressed_to_friday: boolean;
}

export function addComment(
  taskId: number,
  user: { id: number; name: string },
  body: string,
  opts: AddCommentOpts = {},
): AddCommentResult {
  const task = one<Pick<TaskRow, 'id' | 'project_id'>>('SELECT id, project_id FROM tasks WHERE id = ?', taskId);
  if (!task) throw new HttpError(404, 'task not found');
  const text = String(body ?? '').trim();
  if (!text) throw new HttpError(400, 'comment is empty');

  const commentId = insert('comments', {
    task_id: taskId,
    kind: 'user',
    user_id: user.id,
    body: text,
    created_at: nowIso(),
  });

  // Most of what is said here is a question or context for people, not scope - so
  // a comment only becomes a ticket update when asked for, and only while there is
  // a run for it to reach.
  const activeRun = runner.getActiveRun(taskId);
  if (opts.alsoUpdate && activeRun) {
    taskUpdates.addUpdate(taskId, text, 'run_message', { runId: activeRun.id, userId: user.id });
  }

  // "@friday ..." does two things, and they are separate on purpose. The thread's
  // agent answers it here, which is a read-only conversation about the task. The
  // runner separately picks the same comment up as an instruction if a run is in
  // flight. A plain comment does neither.
  const addressed = runner.ADDRESSED_TO_FRIDAY.test(text);
  if (addressed && !discussion.isAnswering(taskId)) {
    // Detached: the reply lands as another comment whenever it is ready, so the
    // person who asked is not left holding an open request.
    void discussion.ask(taskId, text.replace(runner.ADDRESSED_TO_FRIDAY, '').trim()).catch(() => {
      /* recorded as a comment */
    });
  }

  emitState({ project_id: task.project_id, task_id: taskId });
  const comment = one<CommentRow>('SELECT * FROM comments WHERE id = ?', commentId)!;
  return { ...comment, addressed_to_friday: addressed };
}
