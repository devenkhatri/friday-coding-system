// The media seam (docs/video-plan.md, Sub-project 4): what a video run's
// stages can ask Friday to generate - clips, stills, voice, music and sound
// effects - through one set of drivers, a priced registry, a content-addressed
// cache and a per-run budget. The implementation lives in ./media/:
//
// - types.ts     the driver contract and MediaError, whose code the shim prints
// - registry.ts  every provider's models and prices, keyed on model and resolution
// - settings.ts  the project's choices (projects.video), provider resolution, key scrubbing
// - token.ts     the run token a stage's friday-media shim authenticates with
// - paths.ts     keeping every read and write inside the run's worktree
// - cache.ts     serving a request a finished job already answered
// - budget.ts    what a run has committed against the project's budget
// - store.ts     the media_jobs rows and the answer the shim is given
// - jobs.ts      driving a job, polling a vendor, resuming after a restart
// - generate.ts  one call end to end, as routes/media.ts makes it
// - drivers/     one module per provider; only the Fake driver so far
export { MediaError, VendorForgotError } from './media/types.js';
export type { MediaDriver, DriverJob, DriverOutcome, MediaCall } from './media/types.js';
export { REGISTRY, modelsFor, lookup, estimate } from './media/registry.js';
export {
  MEDIA_KEY_SETTINGS,
  scrubKeys,
  projectVideoSettings,
  resolveProvider,
  type ResolvedProvider,
} from './media/settings.js';
export { issueRunToken, revokeIfEnded, runForToken } from './media/token.js';
export { runSpend, checkBudget } from './media/budget.js';
export { getJob, toMediaJob } from './media/store.js';
export { POLL, resumeJobs, settleAll } from './media/jobs.js';
export { generate, jobAnswer, WAIT, type MediaAsk } from './media/generate.js';
export { driverFor } from './media/drivers/index.js';
