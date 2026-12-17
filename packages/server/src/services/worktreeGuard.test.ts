import { describe, test, beforeAll } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WORKTREES_DIR } from '../env.js';
import { settingsFor } from './worktreeGuard.js';

// The boundary between one run's worktree and the run next door. Friday hands
// every run its own tree but they are siblings in one directory, and an
// implement stage runs with edits pre-approved - so this hook is the only thing
// that actually stops a stage writing into its neighbour's tree while that
// neighbour is still working in it.

const OWN = path.join(WORKTREES_DIR, '83-plan-the-api-fe-nvocc-frontend');
const SIBLING = path.join(WORKTREES_DIR, '83-plan-the-api-fe-nvocc-backend');
// Stand-ins for a project-scope stage's task workspace (runner/workspace.ts):
// two worktrees under one task, both writable by the same stage.
const WORKSPACE_BACKEND = path.join(WORKTREES_DIR, '90-cross-repo-change', 'backend');
const WORKSPACE_WEB = path.join(WORKTREES_DIR, '90-cross-repo-change', 'web');

// The hook exactly as the CLI will run it: the command Friday wrote into the
// settings file, not a hand-rolled call that could drift from it.
function hookArgvFor(roots: string | string[]): string[] {
  const file = settingsFor(roots);
  assert.ok(file, 'at least one listed root sits under the worktrees root');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  const entry = settings.hooks.PreToolUse[0];
  return [...String(entry.hooks[0].command).matchAll(/"([^"]*)"/g)].map(m => m[1]);
}

function hookArgv(): string[] {
  const parts = hookArgvFor(OWN);
  assert.equal(parts.length, 4, 'node, the guard, the shared worktrees root, and the one root this stage may write to');
  return parts;
}

// Exit 2 is the CLI's "block this call"; anything else lets the tool through.
function ask(
  toolName: string,
  toolInput: unknown,
  cwd = OWN,
  argv: string[] = hookArgv(),
): { blocked: boolean; reason: string } {
  const [bin, ...args] = argv;
  const res = spawnSync(bin, args, {
    input: JSON.stringify({
      session_id: 's1',
      cwd,
      hook_event_name: 'PreToolUse',
      tool_name: toolName,
      tool_input: toolInput,
    }),
    encoding: 'utf8',
  });
  return { blocked: res.status === 2, reason: res.stderr ?? '' };
}

beforeAll(() => {
  for (const d of [OWN, SIBLING, WORKSPACE_BACKEND, WORKSPACE_WEB]) fs.mkdirSync(d, { recursive: true });
});

describe('the worktree guard', () => {
  test('a settings file is written for a run worktree, and never for a path outside the worktrees root', () => {
    const file = settingsFor(OWN)!;
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    const matcher = settings.hooks.PreToolUse[0].matcher;
    for (const tool of ['Write', 'Edit', 'NotebookEdit', 'Bash']) {
      assert.match(tool, new RegExp(`^(?:${matcher})$`), `${tool} is guarded`);
    }
    // Reading a sibling repo is often exactly the right thing to do; only
    // writing to one does damage, so Read must never reach the hook at all.
    assert.doesNotMatch('Read', new RegExp(`^(?:${matcher})$`));

    assert.equal(settingsFor(path.join(os.tmpdir(), 'somewhere-else')), undefined);
    assert.equal(settingsFor(WORKTREES_DIR), undefined);
    assert.equal(settingsFor(''), undefined);
    // The array form is exactly as picky: nothing to guard is nothing to guard.
    assert.equal(settingsFor([]), undefined);
    assert.equal(settingsFor([WORKTREES_DIR, '']), undefined);
  });

  test("writes inside the run's own worktree go through, by absolute and by relative path", () => {
    assert.equal(ask('Edit', { file_path: path.join(OWN, 'src', 'a.ts') }).blocked, false);
    assert.equal(ask('Write', { file_path: 'report/plan.md' }).blocked, false);
    assert.equal(ask('Bash', { command: `cd "${OWN}" && npm test` }).blocked, false);
  });

  test('a write into the worktree next door is blocked, and the reason names it', () => {
    const target = path.join(SIBLING, 'report', 'api-contract.md');
    const { blocked, reason } = ask('Write', { file_path: target });
    assert.equal(blocked, true);
    assert.ok(reason.includes(target), `the agent is told which path was refused:\n${reason}`);
    assert.ok(reason.includes(OWN), 'and where it may write instead');

    assert.equal(ask('Edit', { file_path: path.join(SIBLING, 'src', 'x.cs') }).blocked, true);
    assert.equal(ask('NotebookEdit', { notebook_path: path.join(SIBLING, 'nb.ipynb') }).blocked, true);
  });

  test('a shell command is not parsed, but naming the neighbour still blocks it', () => {
    // The only way a command reaches another worktree is by spelling out its
    // path, so spelling is all the guard has to recognise - quoting, redirects
    // and the rest of the shell it can leave well alone.
    assert.equal(ask('Bash', { command: `echo done > "${path.join(SIBLING, 'report', 'x.md')}"` }).blocked, true);
    assert.equal(ask('Bash', { command: `cp a.md ${SIBLING}/report/b.md` }).blocked, true);
    // Same path, spelled with the separator a shell prefers - still the neighbour.
    const fwd = (q: string) => q.split(path.sep).join('/');
    assert.equal(ask('Bash', { command: `md5sum ${fwd(SIBLING)}/report/*.md` }).blocked, true);
    // Naming the root itself is not naming a sibling.
    assert.equal(ask('Bash', { command: `ls "${WORKTREES_DIR}"` }).blocked, false);
  });

  test("everything outside the worktrees root is somebody else's business", () => {
    // The guard enforces one rule - stay out of the other runs' trees - and is
    // not a sandbox: temp files, caches and the repo the worktree came from are
    // all still the stage's to use.
    assert.equal(ask('Write', { file_path: path.join(os.tmpdir(), 'scratch.txt') }).blocked, false);
    assert.equal(ask('Bash', { command: 'git status' }).blocked, false);
  });

  test('an unrecognised payload falls open rather than stopping the run', () => {
    const [bin, ...args] = hookArgv();
    for (const input of ['', 'not json', '{}', '{"tool_name":"Edit"}']) {
      const res = spawnSync(bin, args, { input, encoding: 'utf8' });
      assert.notEqual(res.status, 2, `"${input}" must not block a tool call`);
    }
  });

  // A project-scope stage (runner/workspace.ts) is handed every worktree of
  // its task's workspace at once, so a write may land in any of them rather
  // than in one worktree alone.
  describe('several roots, as a project-scope stage gets for its whole task workspace', () => {
    test('a write inside either listed root goes through', () => {
      const argv = hookArgvFor([WORKSPACE_BACKEND, WORKSPACE_WEB]);
      assert.equal(
        ask('Edit', { file_path: path.join(WORKSPACE_BACKEND, 'src', 'a.ts') }, WORKSPACE_BACKEND, argv).blocked,
        false,
      );
      assert.equal(
        ask('Write', { file_path: path.join(WORKSPACE_WEB, 'src', 'b.ts') }, WORKSPACE_BACKEND, argv).blocked,
        false,
      );
    });

    test('a path under the worktrees root but outside both listed roots is refused, naming every root', () => {
      const argv = hookArgvFor([WORKSPACE_BACKEND, WORKSPACE_WEB]);
      const target = path.join(SIBLING, 'report', 'api-contract.md');
      const { blocked, reason } = ask('Write', { file_path: target }, WORKSPACE_BACKEND, argv);
      assert.equal(blocked, true);
      assert.ok(reason.includes(target), `the agent is told which path was refused:\n${reason}`);
      assert.ok(reason.includes(WORKSPACE_BACKEND), 'names the first root it may write to');
      assert.ok(reason.includes(WORKSPACE_WEB), 'and the second');
    });

    test('a single-string call still behaves like one root', () => {
      const argv = hookArgvFor(OWN);
      assert.equal(ask('Edit', { file_path: path.join(OWN, 'src', 'a.ts') }, OWN, argv).blocked, false);
      assert.equal(ask('Write', { file_path: path.join(SIBLING, 'report', 'x.md') }, OWN, argv).blocked, true);
    });
  });
});
