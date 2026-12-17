import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as app from './appUnderTest.js';
import type { DesktopVerification, WebVerification } from './verification.js';

// The product under test, started for real: a tiny server standing in for a
// project's product, listening on the port Friday picked.

const SERVER = `
const http = require('node:http');
const fs = require('node:fs');
fs.writeFileSync(require('node:path').join(process.env.DATA_DIR, 'touched'), 'yes');
http.createServer((req, res) => {
  if (req.url === '/health') { res.end('ok'); return; }
  res.statusCode = 404; res.end();
}).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening on ' + process.env.PORT));
`;

const recipe = (over: Partial<WebVerification> = {}): WebVerification => ({
  kind: 'web',
  start: 'node server.cjs',
  build: null,
  ready: '/health',
  env: { PORT: '{port}', DATA_DIR: '{scratch}' },
  login: null,
  timeoutSec: 30,
  ...over,
});

function worktree(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-aut-'));
  fs.writeFileSync(path.join(dir, 'server.cjs'), SERVER);
  return dir;
}

test('starts the product on a free port with a scratch directory, answers on its ready path, and stops cleanly', async () => {
  const wt = worktree();
  const running = await app.start(recipe(), { worktree: wt, label: 'run-1-verify' });
  try {
    assert.match(running.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await fetch(`${running.url}/health`)).status, 200);
    assert.equal(
      fs.existsSync(path.join(running.scratch, 'touched')),
      true,
      'the product got its scratch directory through {scratch}',
    );
    assert.match(running.output(), /listening on \d+/);
  } finally {
    await running.stop();
  }
  assert.equal(fs.existsSync(running.scratch), false, 'the scratch directory goes with the product');
  await assert.rejects(
    fetch(`${running.url}/health`, { signal: AbortSignal.timeout(2_000) }),
    'the port is closed once stopped',
  );
  fs.rmSync(wt, { recursive: true, force: true });
}, 60_000);

test('a failing build stops everything before the product is started, and carries the output', async () => {
  const wt = worktree();
  await assert.rejects(
    app.start(recipe({ build: 'node -e "console.log(\'tsc: 3 errors\'); process.exit(2)"' }), {
      worktree: wt,
      label: 'run-2-verify',
    }),
    (err: any) =>
      err instanceof app.AppStartError &&
      /build command failed \(exit 2\)/.test(err.message) &&
      /3 errors/.test(err.output),
  );
  fs.rmSync(wt, { recursive: true, force: true });
}, 60_000);

test('a product that exits before it is ready is reported with its output, not waited for', async () => {
  const wt = worktree();
  const t0 = Date.now();
  await assert.rejects(
    app.start(recipe({ start: 'node -e "console.error(\'missing config\'); process.exit(3)"' }), {
      worktree: wt,
      label: 'run-3-verify',
    }),
    (err: any) =>
      err instanceof app.AppStartError && /exited \(code 3\)/.test(err.message) && /missing config/.test(err.output),
  );
  assert.ok(Date.now() - t0 < 15_000, 'an early exit must not run out the ready timeout');
  fs.rmSync(wt, { recursive: true, force: true });
}, 60_000);

test('a product that never answers its ready path is stopped when the timeout runs out', async () => {
  const wt = worktree();
  await assert.rejects(
    app.start(recipe({ ready: '/never', timeoutSec: 3 }), { worktree: wt, label: 'run-4-verify' }),
    (err: any) => err instanceof app.AppStartError && /did not answer \/never within 3s/.test(err.message),
  );
  fs.rmSync(wt, { recursive: true, force: true });
}, 60_000);

test('a base branch on the start options is handed to the stage as FRIDAY_BASE_BRANCH, so friday-e2e run --changed has a base to diff against', async () => {
  const wt = worktree();
  const running = await app.start(recipe(), { worktree: wt, label: 'run-5-verify', baseBranch: 'main' });
  try {
    assert.equal(running.env.FRIDAY_BASE_BRANCH, 'main');
  } finally {
    await running.stop();
  }
  fs.rmSync(wt, { recursive: true, force: true });
}, 60_000);

test('no base branch on the start options means no FRIDAY_BASE_BRANCH key, not an empty one', async () => {
  const wt = worktree();
  const running = await app.start(recipe(), { worktree: wt, label: 'run-6-verify' });
  try {
    assert.equal('FRIDAY_BASE_BRANCH' in running.env, false);
  } finally {
    await running.stop();
  }
  fs.rmSync(wt, { recursive: true, force: true });
}, 60_000);

// A desktop app stands in as a process that opens a debugging port and answers
// /json/version there, which is all the launcher waits for: what Chromium does
// once an Electron app is up and attachable.
const DESKTOP_APP = `
const http = require('node:http');
const port = Number(process.argv[2].split('=')[1]);
http.createServer((req, res) => {
  if (req.url === '/json/version') { res.end('{"Browser":"Chrome/1.2.3"}'); return; }
  res.statusCode = 404; res.end();
}).listen(port, '127.0.0.1', () => console.log('debugging on ' + port));
`;

const desktopRecipe = (over: Partial<DesktopVerification> = {}): DesktopVerification => ({
  kind: 'desktop',
  start: 'node desktop.cjs --remote-debugging-port={cdpPort}',
  build: null,
  env: { APP_DATA_DIR: '{scratch}' },
  login: null,
  timeoutSec: 30,
  ...over,
});

function desktopWorktree(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-desktop-'));
  fs.writeFileSync(path.join(dir, 'desktop.cjs'), DESKTOP_APP);
  return dir;
}

test('a desktop app is started with the debugging port Friday picked, and handed to the stage as FRIDAY_CDP_URL', async () => {
  const wt = desktopWorktree();
  const running = await app.start(desktopRecipe(), { worktree: wt, label: 'run-7-verify' });
  try {
    assert.equal(running.kind, 'desktop');
    assert.equal(running.env.FRIDAY_APP_KIND, 'desktop');
    assert.equal(running.env.FRIDAY_CDP_URL, `http://127.0.0.1:${running.port}`);
    assert.equal((await fetch(`${running.env.FRIDAY_CDP_URL}/json/version`)).status, 200);
  } finally {
    await running.stop();
  }
  assert.equal(fs.existsSync(running.scratch), false, 'the scratch directory goes with the app');
  fs.rmSync(wt, { recursive: true, force: true });
}, 60_000);

test('a desktop app that never opens its debugging port is stopped when the timeout runs out', async () => {
  const wt = desktopWorktree();
  await assert.rejects(
    app.start(desktopRecipe({ start: 'node -e "setTimeout(() => {}, 60000)" -- {cdpPort}', timeoutSec: 3 }), {
      worktree: wt,
      label: 'run-8-verify',
    }),
    (err: any) => err instanceof app.AppStartError && /did not open its debugging port within 3s/.test(err.message),
  );
  fs.rmSync(wt, { recursive: true, force: true });
}, 60_000);

test('the "other" kind starts nothing, runs its build, and still tells the stage what it is', async () => {
  const wt = worktree();
  const running = await app.start(
    { kind: 'other', build: 'node -e "console.log(\'built\')"', login: null, timeoutSec: 120 },
    { worktree: wt, label: 'run-9-verify', baseBranch: 'main' },
  );
  try {
    assert.deepEqual(running.env, { FRIDAY_APP_KIND: 'other', FRIDAY_BASE_BRANCH: 'main' });
    assert.equal(running.pid, null, 'nothing was started');
    assert.match(running.output(), /built/);
  } finally {
    await running.stop();
  }
  await assert.rejects(
    app.start(
      { kind: 'other', build: 'node -e "process.exit(2)"', login: null, timeoutSec: 120 },
      {
        worktree: wt,
        label: 'run-10-verify',
      },
    ),
    (err: any) => err instanceof app.AppStartError && /build command failed \(exit 2\)/.test(err.message),
  );
  fs.rmSync(wt, { recursive: true, force: true });
}, 60_000);
