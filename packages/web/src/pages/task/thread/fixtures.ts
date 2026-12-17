// Named TaskDetail builders for every state docs/task-page-plan.md lists under
// "Step 2: the thread model" ("Fixtures for every state: not started, working
// with a reachable agent, waiting on a plan gate, waiting on a failure, waiting
// on a free question, in review, done, several runs, two repositories, a quick
// change queued and applied"). buildThread.test.ts exercises these; Step 3
// reuses them for its own component tests, which is why every builder is
// exported and takes overrides rather than being inlined into a single test
// file. The row-level builders these compose (makeTask, makeRun, ...) live next
// door in fixtureRows.ts.

// Re-export `at` for direct access by tests.
export { at } from './fixtureRows';

// Re-export all fixtures.
export { done, notStarted } from './fixtures/idle';
export {
  waitingOnAgentQuestion,
  waitingOnFailure,
  waitingOnPlanGate,
  workingLive,
  workingLiveEvents,
} from './fixtures/working';
export {
  inReview,
  investigationWithFollowUp,
  quickChangeQueuedAndApplied,
  severalRuns,
  twoRepos,
} from './fixtures/finished';

// The project those tasks belong to, for the cards that need a member's name or
// a repository's.
export { makeProjectDetail } from './fixtures/project';
