import fs from 'node:fs';
import { one } from '../db.js';
import type { QuestionRow, RunRow, TaskRow } from '../db/rows.js';
import * as attachments from './attachments.js';
import * as runner from './runner.js';
import * as discussion from './discussion.js';
import * as taskUpdates from './taskUpdates.js';
import * as evidence from './evidence.js';
import * as comments from './comments.js';
import { HttpError } from '../util.js';
import { taskTarget } from './workflowTarget.js';
import type { ComposerState, SayRequest, SayResult, WorkflowTarget } from '@friday/shared';

// The one place the box's routing lives (docs/task-page-plan.md, "the box").
// composerState says what Send would do right now; say performs it. The web
// never decides which mechanism a message reaches - it only shows the label and
// the helper line this module hands back.

// What every state builder below is handed: whether the discussion agent is
// free, and what the task's workflow works on.
interface Box {
  canAsk: boolean;
  target: WorkflowTarget;
}

// Fields every ComposerState carries, defaulted to "does not apply" so each
// builder below only names what is actually true for its state.
function emptyState(
  box: Box,
): Pick<ComposerState, 'question_id' | 'run_id' | 'can_interrupt' | 'can_replan' | 'reverify' | 'can_ask' | 'target'> {
  return {
    question_id: null,
    run_id: null,
    can_interrupt: false,
    can_replan: false,
    reverify: false,
    can_ask: box.canAsk,
    target: box.target,
  };
}

function answerState(questionId: number, box: Box): ComposerState {
  return {
    ...emptyState(box),
    action: 'answer',
    label: 'Answer',
    helper: 'Friday is waiting on your answer. Pick an option on the card, or say it in your own words.',
    question_id: questionId,
  };
}

function messageState(runId: number, box: Box): ComposerState {
  return {
    ...emptyState(box),
    action: 'message',
    label: 'Send',
    helper: 'Reaches Friday while it works, usually within seconds. Nothing reruns.',
    run_id: runId,
    can_interrupt: true,
  };
}

function amendState(runId: number, canReplan: boolean, box: Box): ComposerState {
  return {
    ...emptyState(box),
    action: 'amend',
    label: 'Add to the task',
    helper: 'Friday is between steps, so this becomes part of the task and the next step reads it.',
    run_id: runId,
    can_replan: canReplan,
  };
}

// A video task's evidence sets are its cuts, not recorded flows: a change is
// re-rendered by the follow-up itself (runner/followups.ts), so there is
// nothing for the re-record to replay (docs/video-plan.md, "Follow-ups").
function changeState(taskId: number, box: Box): ComposerState {
  if (box.target === 'video') {
    return {
      ...emptyState(box),
      action: 'change',
      label: 'Ask for the change',
      helper: 'A new cut on the same branch. Re-rendered once the change lands.',
    };
  }
  const reverify = evidence.listSets(taskId).length > 0;
  const helper =
    'A quick change on the same branch; the pull request just updates.' +
    (reverify ? ' The recorded flows are re-recorded once it lands.' : '');
  return { ...emptyState(box), action: 'change', label: 'Ask for the change', helper, reverify };
}

function specState(box: Box): ComposerState {
  return {
    ...emptyState(box),
    action: 'spec',
    label: 'Add to the task',
    helper: 'Becomes part of the task, so the work starts from it.',
  };
}

export function composerState(taskId: number): ComposerState {
  const box: Box = { canAsk: !discussion.isAnswering(taskId), target: taskTarget(taskId) };
  const run = runner.getActiveRun(taskId);

  if (run) {
    const question = one<QuestionRow>(
      `SELECT * FROM questions WHERE run_id = ? AND answer IS NULL ORDER BY id DESC LIMIT 1`,
      run.id,
    );
    if (question) return answerState(question.id, box);

    const options = runner.interventionOptions(run.id);
    return options.live ? messageState(run.id, box) : amendState(run.id, options.can_replan, box);
  }

  // The same precondition runner.requestFollowUp uses: a run with a worktree to
  // build on, whether or not it is this task's most recent one.
  const lastWithTree = one<Pick<RunRow, 'id'>>(
    `SELECT id FROM runs WHERE task_id = ? AND worktree IS NOT NULL ORDER BY id DESC LIMIT 1`,
    taskId,
  );
  return lastWithTree ? changeState(taskId, box) : specState(box);
}

// The change a person asks for on work that is already finished, delivered to
// the run that did it rather than to a new follow-up run: the last stage that
// ran is resumed with the words. Null - and the follow-up path takes it from
// there - unless this is exactly the case docs/task-chat-plan.md's decision 9
// describes: a run that finished, a task still in review, and the worktree that
// run worked in still on disk. A failed or canceled run is deliberately not
// revived: that would put a task somebody stopped, or that broke, back into
// 'running' on a tree nobody has looked at, where a follow-up starts from a
// state it can describe. A run that never got a stage off the ground has
// nothing to resume either.
async function reviseLastRun(taskId: number, userId: number, text: string): Promise<SayResult | null> {
  const task = one<Pick<TaskRow, 'status'>>('SELECT status FROM tasks WHERE id = ?', taskId);
  if (task?.status !== 'review') return null;
  const last = one<RunRow>(
    `SELECT * FROM runs WHERE task_id = ? AND worktree IS NOT NULL ORDER BY id DESC LIMIT 1`,
    taskId,
  );
  if (!last || last.status !== 'done' || !fs.existsSync(last.worktree)) return null;
  const stageId = runner.lastStageThatRan(last);
  if (!stageId) return null;
  await runner.sayToStage(last.id, stageId, text, userId);
  return { action: 'change', ack: 'On it. Friday is picking the work back up on the same branch.', queued: false };
}

export async function say(taskId: number, user: { id: number; name: string }, req: SayRequest): Promise<SayResult> {
  const result = await route(taskId, user, req);
  // Whatever the words turned into, the files staged in the box went out with
  // them - so the box stops showing them. They stay owned by the task, which is
  // what every later run reads (services/runner/prompts.ts); only the offer to
  // send them again goes away.
  attachments.markSent('task', taskId, result.message_id ?? null);
  return result;
}

async function route(taskId: number, user: { id: number; name: string }, req: SayRequest): Promise<SayResult> {
  const mode = req.mode ?? 'send';
  const text = String(req.text ?? '').trim();
  if (!text) throw new HttpError(400, 'say something first');

  // The read-only discussion agent, and a plain note to the team: neither one
  // reads or changes the run, so neither needs the state below.
  if (mode === 'ask') {
    if (discussion.isAnswering(taskId)) {
      throw new HttpError(409, 'Friday is already answering a question on this task; wait for that reply first');
    }
    const comment = comments.addComment(taskId, user, `@friday ${text}`);
    return { action: 'ask', ack: 'Friday is reading the task and will answer here.', comment_id: comment.id };
  }
  if (mode === 'note') {
    const comment = comments.addComment(taskId, user, text);
    return { action: 'note', ack: 'Noted for the team.', comment_id: comment.id };
  }

  const state = composerState(taskId);

  if (mode === 'interrupt') {
    if (state.action !== 'message' || !state.can_interrupt) {
      throw new HttpError(400, 'Friday cannot be interrupted right now');
    }
    const result = runner.sendToRun(state.run_id!, text, { userId: user.id, who: user.name, mode: 'interrupt' });
    return {
      action: 'message',
      ack: 'Interrupted. Friday is reading your message now.',
      message_id: result.message_id,
      delivered: result.delivered,
    };
  }

  if (mode === 'replan') {
    if (!state.can_replan) throw new HttpError(400, 'there is nothing to replan yet');
    runner.addIntervention(taskId, text, 'replan', user.id);
    return { action: 'amend', ack: 'Added. Friday rewrites the plan with this at the end of this step.' };
  }

  // mode 'send': whatever composerState says Send does right now.
  switch (state.action) {
    case 'answer': {
      runner.answerQuestion(state.question_id!, text, user.id);
      return {
        action: 'answer',
        ack: 'Answer sent. Friday is picking up where it stopped.',
        question_id: state.question_id!,
      };
    }
    case 'message': {
      const result = runner.sendToRun(state.run_id!, text, { userId: user.id, who: user.name, mode: 'now' });
      return {
        action: 'message',
        ack: 'Got it. It reaches Friday at its next step.',
        message_id: result.message_id,
        delivered: result.delivered,
      };
    }
    case 'amend': {
      runner.addIntervention(taskId, text, 'append', user.id);
      return { action: 'amend', ack: 'Added to the task. The next step reads it.' };
    }
    case 'change': {
      // While the run's own worktree is still there, a change is not a new
      // follow-up run: it is a revise of the stage that produced the work
      // (docs/task-chat-plan.md, decision 9). The same session picks it up and
      // the stages after it run again, so Sync pushes to the same branch and
      // the pull request updates. Only once the worktree is gone - an approved
      // task, cleaned up - does the follow-up path remain.
      const revised = await reviseLastRun(taskId, user.id, text);
      if (revised) return revised;
      const result = await runner.requestFollowUp(taskId, user.id, text, { reverify: state.reverify });
      return {
        action: 'change',
        ack: result.queued
          ? 'Queued. It applies as soon as the current work finishes.'
          : 'On it. A quick change is starting on the same branch.',
        queued: result.queued,
      };
    }
    case 'spec': {
      const update = taskUpdates.addUpdate(taskId, text, 'manual', { userId: user.id });
      return { action: 'spec', ack: 'Added to the task.', update_id: update.id };
    }
    default:
      // Every ComposerAction is handled above; nothing reaches this.
      throw new HttpError(500, `unhandled composer action "${String(state.action)}"`);
  }
}
