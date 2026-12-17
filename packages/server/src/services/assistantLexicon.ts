// Domain words the offline transcriber gets wrong, independent of any one
// project. voice-fix-plan.md Finding E has the real transcripts that lost
// these: "back lock" (backlog), "retreat" (retry), "up next", "planned
// stage" (Plan stage). habits.vocabulary() already repairs project, task,
// label and member names from the database, but it had no board or action
// vocabulary at all. This list has no per-user data in it, so it lives on
// its own here instead of being computed alongside the database lookups.
export const ASSISTANT_LEXICON: readonly string[] = [
  'Friday',
  'backlog',
  'ready',
  'review',
  'done',
  'drafting',
  'draft',
  'plan',
  'board',
  'dashboard',
  'whiteboard',
  'workflow',
  'workflows',
  'run',
  'runs',
  'retry',
  'approve',
  'reopen',
  'start',
  'stop',
  'confirm',
  'discard',
  'task',
  'tasks',
  'ticket',
  'label',
  'assign',
  'priority',
  'P0',
  'P1',
  'P2',
  'P3',
  'Generate with AI',
  'Improve with AI',
];
