import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Spec selection for `friday-e2e run`: which files under e2e/friday to run,
// and (for --changed) which of them the current branch actually touched.
// Kept dependency-free of the browser so it can be unit tested on its own
// (see docs/workflow-speed-plan.md, Phase 1: "verify only what the task
// changed").

const SPEC_RE = /\.spec\.(mjs|js)$/;

export function findSpecs(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findSpecs(p));
    else if (SPEC_RE.test(entry.name)) out.push(p);
  }
  return out.sort();
}

function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    // An unresolvable base ref (a typo'd FRIDAY_BASE_BRANCH, a shallow clone
    // missing the remote branch) is not this function's problem to raise -
    // the caller sees an empty selection and reports it plainly.
    return typeof err?.stdout === 'string' ? err.stdout : '';
  }
}

function refExists(cwd, ref) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// The branch `--changed` diffs against: FRIDAY_BASE_BRANCH from the run's
// environment, or origin/main if that ref exists, else main. A name from the
// environment is resolved the same way: origin/<name> when the checkout has
// that remote-tracking branch (the branch as it actually merges, not
// whatever this worktree's local branch happens to point at today), the
// local ref otherwise.
export function resolveBaseRef(cwd, env = process.env) {
  const name = env.FRIDAY_BASE_BRANCH?.trim() || 'main';
  const remote = `origin/${name}`;
  return refExists(cwd, remote) ? remote : name;
}

// Specs under `specDir` that are new or modified relative to `baseRef`,
// unioning three views since no single `git diff` form covers everything a
// branch can carry:
//   - the merge-base diff (<base>...HEAD): committed work on this branch
//   - the direct diff (<base>): the same, plus whatever is uncommitted
//   - `ls-files --others`: untracked new spec files, which diff never lists
export function changedSpecs({ cwd = process.cwd(), specDir = 'e2e/friday', baseRef } = {}) {
  const base = baseRef ?? resolveBaseRef(cwd);
  const posixSpecDir = specDir.split(path.sep).join('/');
  const paths = new Set();
  const collect = out => {
    for (const line of out.split('\n')) {
      const p = line.trim();
      if (p) paths.add(p);
    }
  };
  collect(git(cwd, ['diff', '--name-only', `${base}...HEAD`, '--', posixSpecDir]));
  collect(git(cwd, ['diff', '--name-only', base, '--', posixSpecDir]));
  collect(git(cwd, ['ls-files', '--others', '--exclude-standard', '--', posixSpecDir]));
  return [...paths]
    .filter(p => SPEC_RE.test(p))
    .map(p => p.split('/').join(path.sep))
    .filter(p => fs.existsSync(path.resolve(cwd, p)))
    .sort();
}

// Turns `friday-e2e run`'s argv into the specs to run, and which of the three
// ways it got there - the empty case is reported differently for `--changed`
// (an actionable "nothing changed" message) than for the plain "no flows in
// the repository at all" case.
export function selectSpecs(args, { cwd = process.cwd(), specDir = 'e2e/friday' } = {}) {
  const changedFlag = args.includes('--changed');
  const explicit = args.filter(a => a !== '--changed');
  if (explicit.length) return { specs: explicit, mode: 'explicit' };
  if (changedFlag) return { specs: changedSpecs({ cwd, specDir }), mode: 'changed' };
  return { specs: findSpecs(specDir), mode: 'all' };
}
