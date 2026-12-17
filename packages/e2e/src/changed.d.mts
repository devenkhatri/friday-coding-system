// Types for changed.mjs, published as "@friday/e2e/changed" so the server can
// ask the same question `friday-e2e run --changed` answers - which flows this
// branch added or modified - from the one implementation, instead of keeping a
// second copy of it that could drift (see services/reverify.ts).

export declare function findSpecs(dir: string): string[];

export declare function resolveBaseRef(cwd: string, env?: Record<string, string | undefined>): string;

export declare function changedSpecs(opts?: { cwd?: string; specDir?: string; baseRef?: string }): string[];

export declare function selectSpecs(
  args: string[],
  opts?: { cwd?: string; specDir?: string },
): { specs: string[]; mode: 'explicit' | 'changed' | 'all' };
