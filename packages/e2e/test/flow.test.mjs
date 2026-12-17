import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { flow, browserInstalled, slug } from '../src/index.mjs';

// The helper against a real browser and a real page: what an agent's flow
// produces on disk is exactly what the evidence collector reads.

const PAGE = `<!doctype html><title>Demo</title>
<h1>Good evening</h1>
<button id="profile">Jwal</button>
<div id="menu" hidden><a href="#">Settings</a></div>
<input type="password" value="hunter2">
<script>document.getElementById('profile').onclick = () => { document.getElementById('menu').hidden = false; };</script>`;

async function serve() {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(PAGE);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}

function runAsync(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, windowsHide: true });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', d => {
      stdout += d;
    });
    child.stderr.on('data', d => {
      stderr += d;
    });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

const browser = await browserInstalled();
const skip = browser.ok ? false : 'chromium is not installed (npx playwright install chromium)';

test(
  'a flow with a failing step writes a failed manifest, one still per step, and the recording',
  { skip, timeout: 120_000 },
  async () => {
    const app = await serve();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-e2e-'));
    try {
      const r = await flow(
        'Profile dropdown opens',
        async ({ page, step }) => {
          await page.goto('/');
          await step('Open the dashboard', async () => {
            await page.getByRole('heading', { name: 'Good evening' }).waitFor();
          });
          await step('Click the profile button', async () => {
            await page.getByRole('button', { name: 'Jwal' }).click();
          });
          await step('The menu shows Sign out', async () => {
            await page.getByRole('link', { name: 'Sign out' }).waitFor({ timeout: 500 });
          });
          await step('Never reached', async () => {});
        },
        { baseURL: app.url, outDir },
      );

      const dir = path.join(outDir, slug('Profile dropdown opens'));
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      assert.deepEqual(
        {
          status: manifest.status,
          flow: manifest.flow,
          target: manifest.target,
          steps: manifest.steps.map(s => `${s.name}:${s.status}`),
          stillsExist: manifest.steps.every(s => s.screenshot && fs.existsSync(path.join(dir, s.screenshot))),
          timesAscend: manifest.steps.every((s, i) => i === 0 || s.at >= manifest.steps[i - 1].at),
          video: manifest.video,
          videoExists: fs.existsSync(path.join(dir, 'flow.webm')) && fs.statSync(path.join(dir, 'flow.webm')).size > 0,
          returnedDir: r.dir,
        },
        {
          status: 'failed',
          flow: 'Profile dropdown opens',
          target: { kind: 'web', url: app.url },
          steps: ['Open the dashboard:passed', 'Click the profile button:passed', 'The menu shows Sign out:failed'],
          stillsExist: true,
          timesAscend: true,
          video: 'flow.webm',
          videoExists: true,
          returnedDir: dir,
        },
      );
      assert.match(manifest.steps[2].error, /Sign out/);
      assert.match(manifest.summary, /Failed at "The menu shows Sign out"/);
    } finally {
      await app.close();
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
);

test(
  'a passing flow is a passed manifest, and a rerun replaces its own directory only',
  { skip, timeout: 120_000 },
  async () => {
    const app = await serve();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-e2e-'));
    try {
      const body = async ({ page, step }) => {
        await page.goto('/');
        await step('Open the dashboard', async () => {
          await page.getByRole('heading', { name: 'Good evening' }).waitFor();
        });
      };
      const other = await flow('Another flow', body, { baseURL: app.url, outDir });
      fs.mkdirSync(path.join(outDir, slug('Passing flow')), { recursive: true });
      fs.writeFileSync(path.join(outDir, slug('Passing flow'), 'stale.png'), 'x');
      const r = await flow('Passing flow', body, { baseURL: app.url, outDir });
      assert.equal(r.status, 'passed');
      assert.equal(r.summary, '1 step passed.');
      assert.equal(fs.existsSync(path.join(r.dir, 'stale.png')), false, 'a rerun starts its directory clean');
      assert.equal(fs.existsSync(path.join(other.dir, 'manifest.json')), true, "another flow's evidence is untouched");
    } finally {
      await app.close();
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
);

test(
  'friday-e2e run executes the specs, exits 1 on a failure, and prints the evidence items to attach',
  { skip, timeout: 180_000 },
  async () => {
    const app = await serve();
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-e2e-run-'));
    try {
      const specDir = path.join(work, 'e2e', 'friday');
      fs.mkdirSync(specDir, { recursive: true });
      fs.writeFileSync(
        path.join(specDir, 'dropdown.spec.mjs'),
        `
      export default async ({ flow }) => {
        await flow('Menu opens', async ({ page, step }) => {
          await page.goto('/');
          await step('Click the profile button', async () => { await page.getByRole('button', { name: 'Jwal' }).click(); });
          await step('Settings is there', async () => { await page.getByRole('link', { name: 'Settings' }).waitFor(); });
        });
        await flow('Sign out is there', async ({ page, step }) => {
          await page.goto('/');
          await step('Look for Sign out', async () => { await page.getByRole('link', { name: 'Sign out' }).waitFor({ timeout: 300 }); });
        });
      };
    `,
      );
      const bin = fileURLToPath(new URL('../bin/run.mjs', import.meta.url));
      // Not spawnSync: the demo server lives in this process and has to keep
      // answering while the flows run.
      const res = await runAsync(process.execPath, [bin, 'run'], {
        cwd: work,
        env: { ...process.env, FRIDAY_APP_URL: app.url },
      });

      assert.equal(res.status, 1, res.stdout + res.stderr);
      assert.match(res.stdout, /PASS {2}Menu opens/);
      assert.match(res.stdout, /FAIL {2}Sign out is there/);
      const line = res.stdout.split('\n').find(l => l.startsWith('[{'));
      assert.deepEqual(JSON.parse(line), [
        { dir: 'e2e-evidence/menu-opens', manifest: 'manifest.json' },
        { dir: 'e2e-evidence/sign-out-is-there', manifest: 'manifest.json' },
      ]);
      assert.ok(fs.existsSync(path.join(work, 'e2e-evidence', 'menu-opens', 'manifest.json')));
    } finally {
      await app.close();
      fs.rmSync(work, { recursive: true, force: true });
    }
  },
);

// A desktop app, as far as the helper is concerned, is a Chromium already
// running with a debugging port open on a window of its own - which is what
// this starts: the browser Playwright ships, launched as a plain process on a
// local page, never through Playwright's own launcher. A file:// window is
// also how an Electron app usually loads its UI.
async function serveDesktopApp() {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-desktop-app-'));
  const page = path.join(appDir, 'index.html');
  fs.writeFileSync(page, PAGE);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-desktop-'));
  const port = 9333 + Math.floor(Math.random() * 400);
  const proc = spawn(
    (await import('playwright')).chromium.executablePath(),
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      pathToFileURL(page).href,
    ],
    { windowsHide: true, stdio: 'ignore' },
  );
  const cdpUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${cdpUrl}/json/version`)).ok) break;
    } catch {
      /* not up yet */
    }
    await new Promise(r => setTimeout(r, 500));
  }
  return {
    cdpUrl,
    running: () => proc.exitCode === null && !proc.killed,
    close: async () => {
      proc.kill();
      await new Promise(r => setTimeout(r, 500));
      // Chromium holds its profile files open for a moment after it goes.
      for (const dir of [userDataDir, appDir]) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          /* the temp directory can wait for the OS */
        }
      }
    },
  };
}

test(
  'a desktop flow attaches to the running app over its debugging port, drives the window that is already open, and leaves the app running',
  { skip, timeout: 180_000 },
  async () => {
    const desktop = await serveDesktopApp();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-e2e-desktop-'));
    try {
      const r = await flow(
        'Desktop menu opens',
        async ({ page, step }) => {
          // No goto: the window the app opened is the one being driven.
          await step('The window shows the dashboard', async () => {
            await page.getByRole('heading', { name: 'Good evening' }).waitFor();
          });
          await step('Click the profile button', async () => {
            await page.getByRole('button', { name: 'Jwal' }).click();
          });
          await step('Settings is there', async () => {
            await page.getByRole('link', { name: 'Settings' }).waitFor();
          });
        },
        { kind: 'desktop', cdpUrl: desktop.cdpUrl, outDir },
      );

      const manifest = JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8'));
      assert.deepEqual(
        {
          status: manifest.status,
          target: manifest.target,
          steps: manifest.steps.map(s => `${s.name}:${s.status}`),
          stillsExist: manifest.steps.every(s => s.screenshot && fs.existsSync(path.join(r.dir, s.screenshot))),
          // A window Playwright did not open cannot be recorded; the stills are
          // the evidence.
          video: manifest.video,
        },
        {
          status: 'passed',
          target: { kind: 'desktop', url: desktop.cdpUrl },
          steps: [
            'The window shows the dashboard:passed',
            'Click the profile button:passed',
            'Settings is there:passed',
          ],
          stillsExist: true,
          video: null,
        },
      );
      assert.equal(desktop.running(), true, 'the app Friday started is still running when the flow ends');
    } finally {
      await desktop.close();
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
);

test('a desktop flow with no app to attach to says so', { skip, timeout: 30_000 }, async () => {
  await assert.rejects(
    flow('Nothing to attach to', async () => {}, { kind: 'desktop', cdpUrl: null }),
    /FRIDAY_CDP_URL is not set/,
  );
});

test('friday-e2e run with no flows says where to write one', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-e2e-empty-'));
  try {
    const bin = fileURLToPath(new URL('../bin/run.mjs', import.meta.url));
    const res = spawnSync(process.execPath, [bin, 'run'], { cwd: work, encoding: 'utf8' });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /no flows found/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test(
  'with FRIDAY_LIVE_DIR set, a running flow writes a frame and a note naming the flow and step, and the note goes when it ends',
  { skip, timeout: 120_000 },
  async () => {
    const app = await serve();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-e2e-'));
    const liveDir = path.join(outDir, 'live');
    try {
      let seen = null;
      await flow(
        'Live',
        async ({ page, step }) => {
          await step('Open', async () => {
            await page.goto(app.url);
          });
          await step('Wait a beat', async () => {
            await page.waitForTimeout(2_500);
            seen = {
              note: JSON.parse(fs.readFileSync(path.join(liveDir, 'latest.json'), 'utf8')),
              frame: fs.statSync(path.join(liveDir, 'latest.jpg')).size,
            };
          });
        },
        { outDir, liveDir },
      );
      assert.equal(seen.note.flow, 'Live');
      assert.equal(seen.note.step, 'Wait a beat');
      assert.equal(seen.note.ext, 'jpg');
      assert.ok(seen.frame > 1_000, 'a real JPEG frame was written');
      assert.equal(fs.existsSync(path.join(liveDir, 'latest.json')), false, 'the note is gone once the flow ends');
    } finally {
      await app.close();
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
);
