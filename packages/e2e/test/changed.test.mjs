import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedSpecs, resolveBaseRef, selectSpecs } from '../src/changed.mjs';

// --changed (docs/workflow-speed-plan.md, Phase 1): a verify stage should
// only run the flow the task added or touched, not every flow in the
// repository. These tests spawn real git repositories, the same reason the
// server's git-backed tests do: a mock of git would just assert an
// assumption back at itself.

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function initRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-e2e-changed-'));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  return dir;
}

function writeSpec(dir, relPath, contents = 'export default async () => {};\n') {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, contents);
}

function commitAll(dir, message) {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message]);
}

test('resolveBaseRef falls back to the local branch when there is no origin remote', () => {
  const dir = initRepo();
  try {
    writeSpec(dir, 'e2e/friday/base.spec.mjs');
    commitAll(dir, 'initial');
    assert.equal(resolveBaseRef(dir), 'main', 'no origin, so the local ref by the default name');
    assert.equal(
      resolveBaseRef(dir, { FRIDAY_BASE_BRANCH: 'develop' }),
      'develop',
      'an explicit name with no matching origin ref still resolves to the local name',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('changedSpecs selects only the specs this branch added or modified, not ones already on the base branch', () => {
  const dir = initRepo();
  try {
    writeSpec(dir, 'e2e/friday/base.spec.mjs');
    writeSpec(dir, 'e2e/friday/support.mjs', 'export const helper = () => {};\n'); // not a spec: no .spec. suffix
    commitAll(dir, 'initial on main');
    git(dir, ['checkout', '-q', '-b', 'feature']);

    // Committed on the branch.
    writeSpec(dir, 'e2e/friday/new-flow.spec.mjs');
    commitAll(dir, 'add new-flow spec');

    // Uncommitted on the branch.
    writeSpec(dir, 'e2e/friday/nested/uncommitted.spec.mjs');

    const specs = changedSpecs({ cwd: dir, specDir: 'e2e/friday' });
    assert.deepEqual(
      specs,
      [
        path.join('e2e', 'friday', 'new-flow.spec.mjs'),
        path.join('e2e', 'friday', 'nested', 'uncommitted.spec.mjs'),
      ].sort(),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('changedSpecs reports nothing when the branch has not touched any spec', () => {
  const dir = initRepo();
  try {
    writeSpec(dir, 'e2e/friday/base.spec.mjs');
    commitAll(dir, 'initial on main');
    git(dir, ['checkout', '-q', '-b', 'feature']);
    fs.writeFileSync(path.join(dir, 'readme.txt'), 'unrelated change\n');
    commitAll(dir, 'unrelated change');

    assert.deepEqual(changedSpecs({ cwd: dir, specDir: 'e2e/friday' }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('changedSpecs honours FRIDAY_BASE_BRANCH via baseRef, not just the default main', () => {
  const dir = initRepo();
  try {
    writeSpec(dir, 'e2e/friday/base.spec.mjs');
    commitAll(dir, 'initial on main');
    git(dir, ['checkout', '-q', '-b', 'release']);
    writeSpec(dir, 'e2e/friday/release-only.spec.mjs');
    commitAll(dir, 'release spec');
    git(dir, ['checkout', '-q', '-b', 'feature']);
    writeSpec(dir, 'e2e/friday/feature-only.spec.mjs');
    commitAll(dir, 'feature spec');

    assert.deepEqual(changedSpecs({ cwd: dir, specDir: 'e2e/friday', baseRef: 'release' }), [
      path.join('e2e', 'friday', 'feature-only.spec.mjs'),
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('selectSpecs: an explicit spec path wins over --changed', () => {
  const { specs, mode } = selectSpecs(['manual.spec.mjs', '--changed'], { cwd: '/does/not/matter' });
  assert.deepEqual(specs, ['manual.spec.mjs']);
  assert.equal(mode, 'explicit');
});

test('selectSpecs: --changed with nothing on the branch returns an empty, reportable selection', () => {
  const dir = initRepo();
  try {
    writeSpec(dir, 'e2e/friday/base.spec.mjs');
    commitAll(dir, 'initial on main');
    const { specs, mode } = selectSpecs(['--changed'], { cwd: dir, specDir: 'e2e/friday' });
    assert.deepEqual(specs, []);
    assert.equal(mode, 'changed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('friday-e2e run --changed exits 2 with an actionable message when the branch touched no spec', () => {
  const dir = initRepo();
  try {
    writeSpec(dir, 'e2e/friday/base.spec.mjs');
    commitAll(dir, 'initial on main');
    const bin = fileURLToPath(new URL('../bin/run.mjs', import.meta.url));
    const res = spawnSync(process.execPath, [bin, 'run', '--changed'], { cwd: dir, encoding: 'utf8' });
    assert.equal(res.status, 2, res.stdout + res.stderr);
    assert.match(res.stderr, /no changed flows/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('friday-e2e run --changed runs only the branch-added spec', () => {
  const dir = initRepo();
  try {
    writeSpec(
      dir,
      'e2e/friday/other.spec.mjs',
      `export default async () => { throw new Error('this pre-existing flow must not run'); };\n`,
    );
    commitAll(dir, 'initial on main');
    git(dir, ['checkout', '-q', '-b', 'feature']);
    writeSpec(
      dir,
      'e2e/friday/new-flow.spec.mjs',
      `export default async ({ flow }) => {
        // No app under test is running; the point of this test is that only
        // this spec was picked, not whether the flow itself can pass.
      };\n`,
    );
    commitAll(dir, 'add new-flow spec');

    const bin = fileURLToPath(new URL('../bin/run.mjs', import.meta.url));
    const res = spawnSync(process.execPath, [bin, 'run', '--changed'], { cwd: dir, encoding: 'utf8' });
    assert.match(res.stdout + res.stderr, /new-flow\.spec\.mjs/);
    assert.doesNotMatch(res.stdout + res.stderr, /other\.spec\.mjs/);
    assert.doesNotMatch(res.stdout, /pre-existing flow must not run/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
