import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from '../services/gitops.js';
import { projectsRouter } from './projects.js';
import {
  makeOwner,
  makeUser,
  makeProject,
  makeRepo,
  joinProject,
  cleanupProject,
  withApp,
  mockClaude,
} from '../test/fixtures.js';

// The code map routes next to the "refresh repo memory" ones they mirror:
// GET reads the live status, POST kicks off a sync (a generate when the
// repository has no map yet, a refresh otherwise) and answers at once with the
// status the repos then update one by one through the state stream. See
// docs/code-map-plan.md, "API".

const runClaude = mockClaude();
vi.mock('../services/claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...(args as [])),
  killTree: () => {},
}));
const codeMap = await import('../services/codeMap.js');

vi.setConfig({ testTimeout: 30_000 });

const made: string[] = [];

async function initRepo(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-route-'));
  made.push(dir);
  await git(['init', '-q', '-b', 'main'], dir);
  for (const [k, v] of [
    ['user.email', 't@t'],
    ['user.name', 't'],
    ['commit.gpgsign', 'false'],
  ])
    await git(['config', k, v], dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'base\n');
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', 'initial'], dir);
  return dir;
}

/** The fake code_map agent: writes exactly what `files` says into the session's cwd. */
function agentWrites(files: Record<string, string>): void {
  runClaude.mockImplementation((opts: { cwd: string }) => {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(opts.cwd, rel)), { recursive: true });
      fs.writeFileSync(path.join(opts.cwd, rel), body);
    }
    return {
      pid: 1,
      outFile: 'x',
      cancel: vi.fn(),
      promise: Promise.resolve({ ok: true, resultText: '', costUsd: 0, sessionId: 's' }),
    };
  });
}

async function cleanup(projectId: number): Promise<void> {
  cleanupProject(projectId);
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}

test('GET /projects/:id/code-map reads the live status, present:false for a repo with no map', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  makeRepo(project.id, { name: 'app', path: '/tmp/no-such-map-repo' });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/code-map`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { running: boolean; repos: Record<string, unknown>[] };
      assert.equal(body.running, false);
      assert.equal(body.repos.length, 1);
      const { repo_id, ...rest } = body.repos[0];
      assert.equal(typeof repo_id, 'number');
      assert.deepEqual(rest, {
        name: 'app',
        present: false,
        areas: 0,
        stale: 0,
        synced_at: null,
        synced_sha: null,
        uncovered: 0,
        pushed: false,
        error: null,
        cost_usd: 0,
      });
    });
  } finally {
    await cleanup(project.id);
  }
});

test('POST /projects/:id/code-map/sync is admin-only', async () => {
  const member = makeUser({ role: 'member' });
  const project = makeProject({ owner: null });
  joinProject(project.id, member.id, 'member');
  makeRepo(project.id, { name: 'app' });
  try {
    await withApp(member.id, projectsRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/code-map/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 403);
    });
  } finally {
    await cleanup(project.id);
  }
});

test('POST /projects/:id/code-map/sync starts a sync and answers 202 with running: true', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const dir = await initRepo();
  makeRepo(project.id, { name: 'app', path: dir, hasRemote: false, defaultBranch: 'main' });
  agentWrites({
    'docs/map/README.md': '<!-- friday-map index synced=pending -->\n# App\n\nWhat it is.\n',
    'docs/map/main.md': '<!-- friday-map covers=file.txt synced=pending -->\n# Main\n\nWhat it does.\n',
  });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/code-map/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 202);
      const body = (await res.json()) as { running: boolean };
      assert.equal(body.running, true, 'the response reflects the sync that was just started');
    });
    await vi.waitFor(() => assert.equal(codeMap.isSyncing(project.id), false), { timeout: 20_000 });
  } finally {
    await cleanup(project.id);
  }
});
