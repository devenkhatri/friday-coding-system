// When the stage box cannot take a message, and what it says instead
// (docs/task-chat-plan.md, "The box"). Pure and component-free, the way
// buildStageThread.ts is: every one of these is a rule the server also
// enforces, so it is worth being able to read them all in one place and test
// them without a render.

export interface BoxState {
  // The task's own status: 'done' means it has been approved and closed,
  // 'review' means a finished run's worktree is still on disk.
  taskStatus: string;
  runStatus: string;
  // The open stage's status, and the kind of question it is parked on, if any.
  stageStatus?: string;
  openQuestionKind?: string | null;
}

// A finished code task has nothing left to send, so its Chat tab draws no box at
// all rather than a disabled one explaining itself - the header already says the
// task is done and offers the way back in. A finished video keeps a box: the cut
// is the deliverable and "swap the music for something brighter" a week later is
// a follow-up typed into it (docs/video-plan.md, "Edit later"), which the task's
// own composer files rather than the stage box.
export function boxHidden(taskStatus: string, target: 'code' | 'video' = 'code'): boolean {
  return taskStatus === 'done' && target !== 'video';
}

// Whether the box at the bottom files a follow-up (the task's composer) rather
// than sending to the open stage: a finished task has no stage left to resume.
export function boxIsFollowUp(taskStatus: string): boolean {
  return taskStatus === 'done';
}

export function blockedReason({ taskStatus, runStatus, stageStatus, openQuestionKind }: BoxState): string | undefined {
  if (runStatus === 'canceled') return 'This run was canceled. Start the task again to continue.';
  // A finished run is revised in the worktree it left behind, and that only
  // survives while the task is still in review - once the task has moved on it
  // is cleaned up, and the server refuses the revise rather than recreate an
  // empty tree and rerun the finishing stages against nothing
  // (runner/stageChat.ts's requireWorktree, the same rule taskChat.ts's
  // reviseLastRun has always kept from the other direction).
  if (runStatus === 'done' && taskStatus !== 'review')
    return "This run's files are gone. Rerun the task to keep working.";
  // A stage parked on an agent's own question, a failed check or the budget
  // guard is waiting for an answer, not for a message: the card is where that
  // answer goes. A gate is different - a message to a stage parked on its own
  // gate is a revision of what the gate is asking about.
  if (stageStatus === 'waiting' && openQuestionKind && openQuestionKind !== 'gate')
    return 'Answer the question on the card first.';
  return undefined;
}
