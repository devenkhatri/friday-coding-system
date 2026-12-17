// The Friday runner: executes a workflow for a task inside a dedicated git worktree.
// Stages are headless Claude sessions. Two protocols connect agent and board:
//   FRIDAY_QUESTION {...}      - agent needs the human; run parks, MCQ appears on the ticket
//   FRIDAY_STAGE_RESULT {...}  - agent declares the stage done or failed
// Parked runs consume nothing; answering resumes the exact session by id.
//
// This file is the runner's public surface and nothing else. The implementation
// lives in ./runner/, one module per concern:
//
//   state.ts         the run row, its stage array, and the queries over both
//   live.ts          the process-wide maps of live handles and run identities
//   events.ts        the run transcript and the marker protocol
//   prompts.ts       everything an agent (or a PR reader) is told
//   evidence.ts      what a stage attaches to show its work
//   questions.ts     parking a run on a human
//   answers.ts       what happens when the human answers
//   autopilot.ts     the counter agent that answers in a person's place on an Autopilot task
//   interventions.ts amendments applied at a stage boundary
//   messages.ts      steering the stage in flight
//   checks.ts        the check command and the independent judge
//   stage.ts         one stage: its attempts, its check rounds, its product
//   lifecycle.ts     starting a run, driving it, and every way it ends
//   stageControl.ts  stopping, skipping and resuming one stage of a run
//   stageChat.ts     the per-stage chat: saying something to one stage
//   finalize.ts      commit, push, PR, summary, reflection
//   followups.ts     small changes on finished work
//   evidenceRun.ts   a flow recorded for work that is already finished
//   recovery.ts      reattaching runs after a restart
//   leadBoard.ts     the board's grouped lead/children card
//
// Sub-modules import each other directly and never import this barrel.

export type { RunRow } from './runner/state.js';
export { activity, getActiveRun, isParkedLead } from './runner/state.js';

export { lastActionLine, readRunEvents } from './runner/events.js';

export { ADDRESSED_TO_FRIDAY, previewStagePrompt } from './runner/prompts.js';

export { planStageIndex, addIntervention, interventionOptions } from './runner/interventions.js';
export type { NotLiveReason } from './runner/interventions.js';

export { MESSAGE_MODES, sendToRun, listRunMessages, listTaskMessages, cancelRunMessage } from './runner/messages.js';
export type { MessageMode, SendMessageOpts } from './runner/messages.js';

export {
  startTask,
  startTaskForRepos,
  rerunFromStage,
  abortRun,
  cancelRun,
  recordReopen,
  stopAllProjectRuns,
  stopStage,
  skipStage,
  resumeStage,
} from './runner/lifecycle.js';

export { sayToStage, withdrawHeld, lastStageThatRan } from './runner/stageChat.js';

export { OPEN_QUESTION_SQL } from './runner/questions.js';

export { updateQuestionText, answerPlanQuestions, answerQuestion } from './runner/answers.js';

export { listDecisions, setTaskAutopilot, handOpenQuestions } from './runner/autopilot.js';

export {
  requestFollowUp,
  listFollowUps,
  ensureTaskWorktree,
  maybeStartFollowUps,
  cleanupTaskWorktree,
} from './runner/followups.js';

export { startEvidenceRun } from './runner/evidenceRun.js';

export { recoverActiveRuns } from './runner/recovery.js';

export { boardLeads } from './runner/leadBoard.js';
