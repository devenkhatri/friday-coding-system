import { describe, expect, it } from 'vitest';
import { blockedReason, boxHidden, boxIsFollowUp } from './boxBlocked';

// Every reason the box refuses a message mirrors one the server enforces, so
// each is asserted here rather than through a render (docs/task-chat-plan.md).

describe('boxHidden', () => {
  it('hides the box on a task that is already done', () => {
    expect(boxHidden('done')).toBe(true);
  });

  it.each(['backlog', 'ready', 'running', 'review'])('keeps the box on a %s task', status => {
    expect(boxHidden(status)).toBe(false);
  });

  // The cut is the deliverable, and editing it later is a follow-up typed here.
  it('keeps the box on a video task that is done, and files it as a follow-up', () => {
    expect(boxHidden('done', 'video')).toBe(false);
    expect(boxIsFollowUp('done')).toBe(true);
    expect(boxIsFollowUp('review')).toBe(false);
  });
});

describe('blockedReason', () => {
  it('lets a running stage of a running run take a message', () => {
    expect(blockedReason({ taskStatus: 'running', runStatus: 'running', stageStatus: 'running' })).toBeUndefined();
  });

  it('refuses a canceled run', () => {
    expect(blockedReason({ taskStatus: 'ready', runStatus: 'canceled', stageStatus: 'stopped' })).toBe(
      'This run was canceled. Start the task again to continue.',
    );
  });

  // A finished run is revised in the worktree it left behind. That worktree
  // only survives while the task is still in review; once the task has moved
  // on, the server refuses the revise rather than recreate an empty tree, so
  // the box has to say so rather than let somebody type into nothing.
  it('refuses a finished run whose task has left review', () => {
    expect(blockedReason({ taskStatus: 'ready', runStatus: 'done', stageStatus: 'done' })).toBe(
      "This run's files are gone. Rerun the task to keep working.",
    );
  });

  it('still takes a message on a finished run while the task is in review', () => {
    expect(blockedReason({ taskStatus: 'review', runStatus: 'done', stageStatus: 'done' })).toBeUndefined();
  });

  it("refuses a stage parked on an agent's own question", () => {
    expect(
      blockedReason({
        taskStatus: 'running',
        runStatus: 'waiting',
        stageStatus: 'waiting',
        openQuestionKind: 'question',
      }),
    ).toBe('Answer the question on the card first.');
  });

  // A message to a stage parked on its own gate is a revision of what the gate
  // is asking about, which is exactly what the box is for.
  it('takes a message on a stage parked on its own gate', () => {
    expect(
      blockedReason({ taskStatus: 'running', runStatus: 'waiting', stageStatus: 'waiting', openQuestionKind: 'gate' }),
    ).toBeUndefined();
  });
});
