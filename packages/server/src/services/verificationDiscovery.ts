// Works out how to start a project's product, and adopts what projects
// answered before discovery existed (docs/verification-discovery-plan.md).
// The implementation lives in verificationDiscovery/; this file keeps the
// import path short.
export { ensureRecipe, rediscover, saveLogin, MAX_ROUNDS } from './verificationDiscovery/discover.js';
export type { DiscoveryOpts, RecipeResult } from './verificationDiscovery/discover.js';
export { adoptRecordedNotes } from './verificationDiscovery/adopt.js';
