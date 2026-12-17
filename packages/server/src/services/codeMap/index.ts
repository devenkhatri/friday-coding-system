// The module's public surface. Sub-modules import each other directly and
// never import this barrel.

export type { Header, MapFile } from './format.js';
export { MAP_DIR, INDEX_FILE, HEADER_RE, parseHeader, stampHeader, readMap, hasMap } from './format.js';

export type { Change } from './stale.js';
export { covered, staleness, changesSince, dropTestsAndDocs, headSha, isTestFile, uncoveredFiles } from './stale.js';

export { bootstrapPrompt, refreshPrompt, runMapAgent, confine, dirtyPaths, stamp, diffSummary } from './agent.js';

export type { BaseSyncResult } from './sync.js';
export { refreshForRun, syncBase, afterMerge, startSync, isSyncing } from './sync.js';

export { status } from './status.js';
