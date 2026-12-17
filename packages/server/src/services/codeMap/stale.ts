import { git } from '../gitops.js';
import type { MapFile } from './format.js';
import { MAP_DIR } from './format.js';

// A test file belongs to the file it tests: `runner.test.ts` and
// `stage.stream.test.ts` count as `runner.ts` and `stage.ts`, so a map that
// names source files one by one (the shape a bootstrap tends to write) still
// goes stale when only a test changed. Friday's own first map left 114 test
// files "uncovered" for exactly this reason.
const TEST_FILE_RE = /^(.*?)(?:\.[^./]+)*\.(?:test|spec)(\.[a-z]+)$/i;
function subjectOf(p: string): string | null {
  const m = TEST_FILE_RE.exec(p);
  return m ? `${m[1]}${m[2]}` : null;
}

// The same rule, exposed for a caller that only needs to know whether a path
// is a test rather than what it tests - sync.ts uses it to keep a test-only
// change from starting a refresh (round two, step 5).
export function isTestFile(p: string): boolean {
  return TEST_FILE_RE.test(p.replace(/\\/g, '/'));
}

// A refresh nobody needs: a test file proves nothing about the code it tests
// that the map does not already say, and a plan document under `docs/` is not
// the code the map describes at all. Dropping both before staleness is judged
// means a branch that only touched `runner.test.ts` or added a page to
// `docs/` starts no agent (round two, step 5). `docs/map/` itself is left
// alone here - `staleness()` already treats it as invisible, so there is
// nothing for this filter to protect it from.
//
// Lives here, not in sync.ts, because `status.ts`'s `liveMap` needs the same
// filter: it used to run `staleness()` on the raw change list, so an area
// whose only committed change was a test file or a `docs/` page read as stale
// forever - no refresh (which does apply this filter) could ever have agreed
// and cleared it (round three).
export function dropTestsAndDocs(changes: Change[]): Change[] {
  return changes.filter(c => {
    if (isTestFile(c.path)) return false;
    if (c.path.startsWith('docs/') && c.path !== MAP_DIR && !c.path.startsWith(`${MAP_DIR}/`)) return false;
    return true;
  });
}

// A prefix ending in '/' covers everything under it; any other prefix covers
// only that exact path, or a test of it. No globs (decision 2 in the plan), so
// this is the entire matching rule.
export function covered(covers: string[], p: string): boolean {
  const norm = p.replace(/\\/g, '/');
  const subject = subjectOf(norm);
  return covers.some(prefix => {
    const pre = prefix.replace(/\\/g, '/');
    if (pre.endsWith('/')) return norm.startsWith(pre);
    return norm === pre || subject === pre;
  });
}

export interface Change {
  path: string;
  added: boolean;
  deleted: boolean;
}

export function staleness(
  map: { index: MapFile | null; areas: MapFile[] },
  changes: Change[],
): { stale: MapFile[]; uncovered: string[]; indexStale: boolean } {
  const stale: MapFile[] = [];
  const uncovered: string[] = [];
  let addOrDeleteUncovered = false;

  for (const change of changes) {
    const p = change.path.replace(/\\/g, '/');
    if (p === MAP_DIR || p.startsWith(`${MAP_DIR}/`)) continue; // the map never makes itself stale

    let matched = false;
    for (const area of map.areas) {
      if (!covered(area.covers, p)) continue;
      matched = true;
      if (!stale.includes(area)) stale.push(area);
    }
    if (!matched) {
      uncovered.push(p);
      if (change.added || change.deleted) addOrDeleteUncovered = true;
    }
  }

  return { stale, uncovered, indexStale: stale.length > 0 || addOrDeleteUncovered };
}

export async function headSha(dir: string): Promise<string> {
  const { stdout } = await git(['rev-parse', 'HEAD'], dir);
  return stdout.trim();
}

function mergeChange(into: Map<string, Change>, p: string, added: boolean, deleted: boolean): void {
  const norm = p.replace(/\\/g, '/');
  const existing = into.get(norm);
  into.set(norm, {
    path: norm,
    added: (existing?.added ?? false) || added,
    deleted: (existing?.deleted ?? false) || deleted,
  });
}

// Turns one `git diff --name-status` listing into merged Change entries.
// Renames (R100\told\tnew) become a delete of the old path and an add of the
// new one; copies (C100\tfrom\tto) add only the new path, since the source
// still exists. Everything else that is not a plain add or delete (modified,
// type-changed, ...) is neither added nor deleted.
function applyNameStatus(into: Map<string, Change>, stdout: string): void {
  for (const line of stdout.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    const parts = t.split('\t');
    const status = parts[0];
    if (status.startsWith('R')) {
      if (parts[1]) mergeChange(into, parts[1], false, true);
      if (parts[2]) mergeChange(into, parts[2], true, false);
    } else if (status.startsWith('C')) {
      const to = parts[2] ?? parts[1];
      if (to) mergeChange(into, to, true, false);
    } else if (status === 'A') {
      if (parts[1]) mergeChange(into, parts[1], true, false);
    } else if (status === 'D') {
      if (parts[1]) mergeChange(into, parts[1], false, true);
    } else if (parts[1]) {
      mergeChange(into, parts[1], false, false);
    }
  }
}

// The changes between `fromRef` and the worktree right now: everything
// committed since `fromRef`, plus - when `workingTree` is on - whatever the
// working tree carries on top (staged or not, tracked or brand new). Null when
// `fromRef` is not a commit this repo knows about - callers treat that as
// "everything is stale" rather than trying to diff against it.
//
// `workingTree` defaults to true, the behaviour every caller but `status()`
// wants: a run's own worktree and a base-branch sync both need to see the work
// still sitting uncommitted on top of HEAD. `status()` passes false, because it
// reads a developer's own clone - an untracked scratch file or an uncommitted
// edit there is not code anyone has shipped, and must not turn the map red on
// the Repositories tab for work nobody asked it to look at (round two, step 1).
export async function changesSince(
  dir: string,
  fromRef: string,
  opts?: { workingTree?: boolean },
): Promise<Change[] | null> {
  const workingTree = opts?.workingTree ?? true;
  const known = await git(['rev-parse', '--verify', '--quiet', `${fromRef}^{commit}`], dir).then(
    () => true,
    () => false,
  );
  if (!known) return null;

  const merged = new Map<string, Change>();

  const committed = await git(
    ['-c', 'core.quotepath=false', 'diff', '--name-status', '-M', `${fromRef}..HEAD`],
    dir,
  ).then(
    r => r.stdout,
    () => '',
  );
  applyNameStatus(merged, committed);

  if (workingTree) {
    const working = await git(['-c', 'core.quotepath=false', 'diff', '--name-status', '-M', 'HEAD'], dir).then(
      r => r.stdout,
      () => '',
    );
    applyNameStatus(merged, working);

    const untracked = await git(['ls-files', '--others', '--exclude-standard'], dir).then(
      r =>
        r.stdout
          .split('\n')
          .map(s => s.trim())
          .filter(Boolean),
      () => [],
    );
    for (const p of untracked) mergeChange(merged, p, true, false);
  }

  return [...merged.values()];
}

// The extensions worth a map's attention - source the way the plan means it,
// not a generated lockfile or a binary asset. Kept flat and explicit, the same
// spirit as the header's no-globs rule: a reader can see the whole list at a
// glance rather than guess at a pattern.
const SOURCE_EXT_RE =
  /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|py|rb|go|java|kt|swift|cs|php|rs|vue|svelte|css|scss|yaml|yml|sql|graphql|proto|sh|ps1)$/i;

// Directories no area file is ever expected to cover: the map's own folder,
// and everything a build or a package manager owns rather than a person.
const UNCOVERED_SKIP_RE = /(^|\/)(docs\/map|node_modules|dist|build|coverage|vendor|\.git)\//;

// Where round two's drift hides: `staleness()` only ever looks at paths that
// *changed*, so a file nobody ever put in a `covers` list - present since
// before the map existed, or added by a change the agent's `covers` edit
// missed - never makes anything stale. This walks every tracked file instead
// and asks the same `covered()` rule whether some area claims it; `status()`
// surfaces the count so the gap is visible even though it is never "stale".
export async function uncoveredFiles(dir: string, map: { index: MapFile | null; areas: MapFile[] }): Promise<string[]> {
  const { stdout } = await git(['ls-files'], dir);
  const out: string[] = [];
  for (const raw of stdout.split('\n')) {
    const p = raw.trim().replace(/\\/g, '/');
    if (!p) continue;
    if (!SOURCE_EXT_RE.test(p)) continue;
    if (isTestFile(p)) continue;
    if (UNCOVERED_SKIP_RE.test(p) || p === MAP_DIR || p.startsWith(`${MAP_DIR}/`)) continue;
    let matched = false;
    for (const area of map.areas) {
      if (covered(area.covers, p)) {
        matched = true;
        break;
      }
    }
    if (!matched) out.push(p);
  }
  return out;
}
