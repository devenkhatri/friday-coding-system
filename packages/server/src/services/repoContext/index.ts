// The module's public surface. Sub-modules import each other directly and
// never import this barrel.

export type { Named, Inventory } from './scan.js';
export { scan, toolingSection } from './scan.js';

export { memoryName, isSyncedName, SYNCED_SUFFIX } from './digest.js';

export type { ManifestFiles } from './manifest.js';
export { manifestFiles, MAX_MANIFEST_CHARS } from './manifest.js';

export type { RepoStatus } from './sync.js';
export { getRow, isSyncing, startSync, status, toolingForPrompt } from './sync.js';

export type { RepoContextRow } from '../../db/rows.js';
