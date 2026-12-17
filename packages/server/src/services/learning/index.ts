// The failure learning loop.
//
// Every failure signal a run produces (a stage that failed, a run that died, a
// human who aborted, reopened, or asked for changes) is recorded as an incident.
// When the same task later succeeds, the incident is paired with what fixed it.
// A post-mortem agent then turns incident + fix into a structured lesson: the
// situation it applies to, the symptom that identifies it, and the rule to follow.
//
// Lessons are ranked against the next stage that runs (same stage id, workflow,
// keywords in the task) and only the relevant few are injected, as hard rules.
// A lesson that precedes a success gains confidence; one that fails to prevent
// the same failure loses it; unused lessons decay. A failure that keeps coming
// back despite a lesson is escalated as a ticket on Friday's own board.
//
// This file is the loop's public surface and nothing else. The implementation
// lives alongside it, one module per concern:
//
//   types.ts         the shared types, tunables, and pure leaf helpers
//   categories.ts    the closed-vocabulary category: classify(), stageCategories(), backfillCategories()
//   incidents.ts     recording failures, pairing them with fixes, escalation
//   lessons.ts       lesson CRUD and similarity search
//   ranking.ts       scoring lessons against a stage and rendering the prompt block
//   reinforcement.ts confidence changes: demote, reinforce, decay
//   postmortem.ts    the agent that turns incidents into lessons, and run settlement
//
// Sub-modules import each other directly and never import this barrel.

export * from './types.js';
export * from './categories.js';
export * from './incidents.js';
export * from './lessons.js';
export * from './ranking.js';
export * from './reinforcement.js';
export * from './postmortem.js';
