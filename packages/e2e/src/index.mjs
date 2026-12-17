import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { Device } from './android.mjs';
import { removeDirWithRetry } from './fsx.mjs';

export { Device, adb, adbPath } from './android.mjs';

// Friday's flow helper: the one way a verification stage drives the product.
//
// An agent writes a flow - a named sequence of steps against the app under
// test - and this runs it in a headless browser, records the whole thing,
// takes a still after every step, and writes the manifest Friday's evidence
// collector reads (see packages/server/src/services/evidence.ts). Every flow
// produces the same shape, which is what makes the storyboard, the compare
// view and the re-verify button possible without the agent doing anything
// special.
//
//   export default async ({ flow }) => flow('Profile dropdown opens', async ({ page, step }) => {
//     await page.goto('/');
//     await step('Open the dashboard', async () => { await page.getByRole('heading', { name: /Good/ }).waitFor(); });
//     await step('Click the profile button', async () => { await page.getByRole('button', { name: 'Jwal' }).click(); });
//     await step('The menu shows Sign out', async () => { await page.getByRole('menuitem', { name: 'Sign out' }).waitFor(); });
//   });
//
// A step that throws fails the flow: it is recorded with its error, the still
// shows the state at that moment, and the steps after it do not run. The
// manifest's status is what the check command's exit code is built from.

export const DEFAULT_OUT_DIR = 'e2e-evidence';
const VIEWPORT = { width: 1280, height: 800 };

export const slug = s =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'flow';

// Playwright's errors put the useful part - what it was waiting for - on a
// later line under "Call log"; a finding has to carry that, not just the timeout.
export function errorText(err) {
  // The call log is colored for a terminal; a finding is not one.
  const lines = String(err?.message ?? err)
    // eslint-disable-next-line no-control-regex -- stripping ANSI color codes needs the literal ESC byte
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  const detail = lines.slice(1).find(l => /^-?\s*(waiting for|locator resolved|expected|received)/i.test(l));
  return [lines[0] ?? 'failed', detail?.replace(/^-\s*/, '')].filter(Boolean).join(' - ').slice(0, 500);
}

class StepFailed extends Error {
  constructor(name, cause) {
    super(`step "${name}" failed: ${cause?.message ?? cause}`);
    this.name = 'StepFailed';
    this.cause = cause;
  }
}

// The live view: while a flow runs, a frame every second (two on a device) is
// written to FRIDAY_LIVE_DIR - latest.jpg or latest.png plus latest.json naming
// the flow and the step - for Friday to show beside the run. Frames are written
// whole (a temp file renamed into place), one capture at a time, and the JSON
// is removed when the flow ends so the viewer knows it is over.
function liveFrames(dir, ext, capture, intervalMs) {
  if (!dir) return { step: () => {}, stop: () => {} };
  fs.mkdirSync(dir, { recursive: true });
  let current = '';
  let flowName = '';
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const buf = await capture();
      if (!buf) return;
      const tmp = path.join(dir, `latest.${ext}.tmp`);
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, path.join(dir, `latest.${ext}`));
      fs.writeFileSync(
        path.join(dir, 'latest.json'),
        JSON.stringify({ flow: flowName, step: current, at: new Date().toISOString(), ext }),
      );
    } catch {
      /* a missed frame is nothing */
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  return {
    start: name => {
      flowName = name;
      void tick();
    },
    step: name => {
      current = name;
    },
    stop: () => {
      clearInterval(timer);
      try {
        fs.rmSync(path.join(dir, 'latest.json'), { force: true });
      } catch {
        /* gone */
      }
    },
  };
}

// Runs one flow and writes its evidence directory. Resolves with the manifest
// (plus `dir`) whether the flow passed or failed; rejects only when the flow
// could not run at all (no browser, no app URL).
//
// Which product it drives comes from the stage's environment: FRIDAY_APP_KIND
// "android" hands the body a `device` on the emulator, "desktop" attaches to
// the running desktop app over its debugging port and hands the body that
// window's `page`, and anything else launches a browser and hands the body a
// fresh `page`. Every one of them writes the same evidence directory.
export async function flow(name, body, opts = {}) {
  const kind = opts.kind ?? process.env.FRIDAY_APP_KIND ?? 'web';
  if (kind === 'android') return flowAndroid(name, body, opts);
  if (kind === 'desktop') return flowDesktop(name, body, opts);
  return flowWeb(name, body, opts);
}

// The evidence directory for a flow, emptied of whatever a previous run of the
// same flow left there.
function flowDir(name, opts) {
  const root = path.resolve(opts.outDir ?? process.env.FRIDAY_EVIDENCE_DIR ?? DEFAULT_OUT_DIR);
  const dir = path.join(root, slug(name));
  removeDirWithRetry(dir);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function flowWeb(name, body, opts = {}) {
  const baseURL = opts.baseURL ?? process.env.FRIDAY_APP_URL ?? null;
  const dir = flowDir(name, opts);
  const videoDir = path.join(dir, '.video');

  const browser = await chromium.launch({ headless: opts.headless ?? true });
  const context = await browser.newContext({
    baseURL: baseURL ?? undefined,
    viewport: VIEWPORT,
    recordVideo: { dir: videoDir, size: VIEWPORT },
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();
  return drivePage(name, body, opts, {
    dir,
    page,
    context,
    target: { kind: 'web', url: baseURL ?? '' },
    // Closing the context is what finalizes the recording.
    finish: async () => {
      const video = page.video();
      await context.close();
      let videoFile = null;
      try {
        const recorded = video ? await video.path() : null;
        if (recorded && fs.existsSync(recorded)) {
          fs.renameSync(recorded, path.join(dir, 'flow.webm'));
          videoFile = 'flow.webm';
        }
      } catch {
        /* a missing recording is not a failed flow */
      }
      removeDirWithRetry(videoDir);
      await browser.close();
      return videoFile;
    },
  });
}

// The same flow against a desktop app: the app is already running (Friday
// started it from the worktree) and this attaches to it over the debugging
// port it was given, FRIDAY_CDP_URL. The body drives the window that is
// already open - there is no page.goto for a desktop app - and the evidence is
// stills rather than a video, since a window Playwright did not open cannot be
// recorded.
async function flowDesktop(name, body, opts = {}) {
  const cdpUrl = opts.cdpUrl ?? process.env.FRIDAY_CDP_URL ?? null;
  if (!cdpUrl)
    throw new Error(
      'no desktop app: FRIDAY_CDP_URL is not set (the stage needs the app running with a debugging port)',
    );
  const dir = flowDir(name, opts);
  const browser = await chromium.connectOverCDP(cdpUrl);
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = context.pages().find(p => !p.isClosed()) ?? (await context.waitForEvent('page', { timeout: 30_000 }));
  await page.bringToFront().catch(() => {});
  return drivePage(name, body, opts, {
    dir,
    page,
    context,
    target: { kind: 'desktop', url: cdpUrl },
    // Disconnects; the app itself keeps running, and Friday stops it when the
    // stage ends. Nothing here created a context, so nothing of the app's is
    // torn down with the connection.
    finish: async () => {
      await browser.close().catch(() => {});
      return null;
    },
  });
}

// Everything a flow does once there is a page to drive: the live frames, the
// steps with a still after each, and the manifest. Shared by the web and
// desktop flows, which differ only in how the page is obtained and whether
// there is a recording to finalize.
async function drivePage(name, body, opts, { dir, page, context, target, finish }) {
  const startedAt = new Date();
  const t0 = Date.now();
  const steps = [];
  let failed = false;
  const live = liveFrames(
    opts.liveDir ?? process.env.FRIDAY_LIVE_DIR ?? null,
    'jpg',
    () =>
      page
        .screenshot({ type: 'jpeg', quality: 55, mask: [page.locator('input[type="password"]')], timeout: 900 })
        .catch(() => null),
    1000,
  );
  live.start?.(String(name));

  // Password fields are masked in every still, so a login step cannot leak a
  // credential into the ticket.
  const still = async file => {
    try {
      await page.screenshot({
        path: path.join(dir, file),
        mask: [page.locator('input[type="password"]')],
        timeout: 10_000,
      });
      return file;
    } catch {
      return null;
    }
  };

  const step = async (stepName, fn) => {
    if (failed) throw new StepFailed(stepName, new Error('an earlier step failed'));
    const n = String(steps.length + 1).padStart(2, '0');
    const record = { name: String(stepName), at: null, status: 'passed', error: null, screenshot: null };
    steps.push(record);
    live.step(record.name);
    try {
      await fn(page);
    } catch (err) {
      record.status = 'failed';
      record.error = errorText(err);
      failed = true;
    }
    record.at = Math.round((Date.now() - t0) / 100) / 10;
    record.screenshot = await still(`${n}-${slug(stepName)}.png`);
    if (failed) throw new StepFailed(stepName, new Error(record.error));
  };

  let flowError = null;
  try {
    await body({ page, step, context });
  } catch (err) {
    if (!(err instanceof StepFailed)) {
      // The body itself broke outside a step: still evidence, still a failure.
      flowError = errorText(err);
      failed = true;
      steps.push({
        name: 'Flow ended unexpectedly',
        at: Math.round((Date.now() - t0) / 100) / 10,
        status: 'failed',
        error: flowError,
        screenshot: await still(`${String(steps.length + 1).padStart(2, '0')}-flow-ended.png`),
      });
    }
  }

  live.stop();
  const videoFile = await finish();

  const manifest = {
    flow: String(name),
    target,
    video: videoFile,
    status: failed ? 'failed' : 'passed',
    summary: failed
      ? (flowError ??
        `Failed at "${steps.find(s => s.status === 'failed')?.name}": ${steps.find(s => s.status === 'failed')?.error}`)
      : `${steps.length} step${steps.length === 1 ? '' : 's'} passed.`,
    started_at: startedAt.toISOString(),
    finished_at: new Date().toISOString(),
    steps: steps.map(s => ({
      name: s.name,
      screenshot: s.screenshot,
      at: s.at,
      status: s.status,
      error: s.error ?? undefined,
    })),
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { ...manifest, dir };
}

// The same flow on an Android emulator: the stage's environment names the
// device (FRIDAY_DEVICE_SERIAL) and the app (FRIDAY_APP_ID); the recording is
// screenrecord on the device, the stills are screencap, and every step is
// timed against the moment the recording started.
async function flowAndroid(name, body, opts = {}) {
  const serial = opts.serial ?? process.env.FRIDAY_DEVICE_SERIAL;
  const appId = opts.appId ?? process.env.FRIDAY_APP_ID ?? null;
  if (!serial)
    throw new Error('no device: FRIDAY_DEVICE_SERIAL is not set (the stage needs the product running on an emulator)');
  const root = path.resolve(opts.outDir ?? process.env.FRIDAY_EVIDENCE_DIR ?? DEFAULT_OUT_DIR);
  const dir = path.join(root, slug(name));
  removeDirWithRetry(dir);
  fs.mkdirSync(dir, { recursive: true });

  const device = new Device(serial, appId);
  const startedAt = new Date();
  device.startRecording();
  const t0 = Date.now();
  const steps = [];
  let failed = false;
  const live = liveFrames(
    opts.liveDir ?? process.env.FRIDAY_LIVE_DIR ?? null,
    'png',
    () => device.screencap().catch(() => null),
    2000,
  );
  live.start?.(String(name));

  const still = async file => {
    try {
      await device.screenshot(path.join(dir, file));
      return file;
    } catch {
      return null;
    }
  };
  const step = async (stepName, fn) => {
    if (failed) throw new StepFailed(stepName, new Error('an earlier step failed'));
    const n = String(steps.length + 1).padStart(2, '0');
    const record = { name: String(stepName), at: null, status: 'passed', error: null, screenshot: null };
    steps.push(record);
    live.step(record.name);
    try {
      await fn(device);
    } catch (err) {
      record.status = 'failed';
      record.error = errorText(err);
      failed = true;
    }
    record.at = Math.round((Date.now() - t0) / 100) / 10;
    record.screenshot = await still(`${n}-${slug(stepName)}.png`);
    if (failed) throw new StepFailed(stepName, new Error(record.error));
  };

  let flowError = null;
  try {
    await body({ device, step });
  } catch (err) {
    if (!(err instanceof StepFailed)) {
      flowError = errorText(err);
      failed = true;
      steps.push({
        name: 'Flow ended unexpectedly',
        at: Math.round((Date.now() - t0) / 100) / 10,
        status: 'failed',
        error: flowError,
        screenshot: await still(`${String(steps.length + 1).padStart(2, '0')}-flow-ended.png`),
      });
    }
  }

  live.stop();
  const videoFile = (await device.stopRecording(path.join(dir, 'flow.mp4'))) ? 'flow.mp4' : null;
  const manifest = {
    flow: String(name),
    target: { kind: 'android', url: appId ?? serial },
    video: videoFile,
    status: failed ? 'failed' : 'passed',
    summary: failed
      ? (flowError ??
        `Failed at "${steps.find(s => s.status === 'failed')?.name}": ${steps.find(s => s.status === 'failed')?.error}`)
      : `${steps.length} step${steps.length === 1 ? '' : 's'} passed.`,
    started_at: startedAt.toISOString(),
    finished_at: new Date().toISOString(),
    steps: steps.map(s => ({
      name: s.name,
      screenshot: s.screenshot,
      at: s.at,
      status: s.status,
      error: s.error ?? undefined,
    })),
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { ...manifest, dir };
}

// Whether the browser this helper drives is installed. The doctor asks.
export async function browserInstalled() {
  try {
    const exe = chromium.executablePath();
    return { ok: !!exe && fs.existsSync(exe), path: exe };
  } catch (err) {
    return { ok: false, path: null, error: String(err?.message ?? err) };
  }
}
