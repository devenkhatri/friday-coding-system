import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

// The voice harness: the whole listening path, end to end, with real audio.
//
// A scenario plays a WAV file into Chromium as if it were the microphone, so
// the voice detector (Silero) and the transcriber (Whisper, on wasm) that the
// desktop app uses are the ones under test - not a fake that emits the words we
// wanted to hear. The only thing stubbed is the brain: every POST to
// /api/assistant/say and /api/assistant/say/stream is answered from the
// scenario's canned replies and recorded, so a test can assert exactly what
// reached it, and nothing else.
//
//   const r = await runVoiceScenario({ fixture: 'request.wav' });
//   assert.equal(r.requests.length, 1);
//   assert.match(r.requests[0].text.toLowerCase(), /task board/);
//
// It is slow: the first run downloads about 40 MB of model from the Hugging
// Face hub, and every run pays real time for the audio to play. That is why it
// lives behind `npm run test:voice` and its own CI job rather than in `npm test`.

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURE_DIR = path.join(HERE, '..', 'fixtures', 'voice');
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const WEB_DIST = path.join(REPO_ROOT, 'packages', 'web', 'dist');
const SERVER_DIR = path.join(REPO_ROOT, 'packages', 'server');

// Where the browser profile and the server's data directory go. The profile is
// kept between runs on purpose: the Whisper weights live in its HTTP cache, so
// only the first run on a machine pays the download.
export const VOICE_OUT_DIR = path.resolve(
  process.env.FRIDAY_VOICE_OUT_DIR ?? path.join(REPO_ROOT, 'e2e-evidence', 'voice'),
);

// The reply the stub gives when a scenario does not say otherwise. `ui` is empty
// so nothing navigates and the panel stays where the audio can reach it.
const DEFAULT_REPLY = { say: 'Okay.', actions: [], ui: [], done: false, cost_usd: 0 };

export function fixturePath(fixture) {
  const p = path.isAbsolute(fixture) ? fixture : path.join(FIXTURE_DIR, fixture);
  if (!fs.existsSync(p)) throw new Error(`voice fixture not found: ${p}`);
  return p;
}

// How long the fixture takes to play, straight from its RIFF header, so a
// scenario knows when the microphone has run dry without being told.
export function wavDurationMs(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`not a RIFF/WAVE file: ${file}`);
  }
  let byteRate = 0;
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (id === 'fmt ') byteRate = buf.readUInt32LE(pos + 16);
    if (id === 'data') return byteRate ? Math.round((size / byteRate) * 1000) : 0;
    pos += 8 + size + (size % 2);
  }
  throw new Error(`no data chunk in ${file}`);
}

export function webBuilt() {
  return fs.existsSync(path.join(WEB_DIST, 'index.html'));
}

export async function browserInstalled() {
  try {
    const exe = chromium.executablePath();
    return { ok: !!exe && fs.existsSync(exe), path: exe };
  } catch (err) {
    return { ok: false, path: null, error: String(err?.message ?? err) };
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Waits until a promise-returning check passes, or gives up with the last error.
async function until(check, timeoutMs, everyMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const v = await check();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    await sleep(everyMs);
  }
  throw new Error(`timed out after ${timeoutMs}ms${last ? `: ${last.message}` : ''}`);
}

// Friday's own server on a throwaway port and a throwaway data directory,
// serving the built web app. Everything the panel needs except the brain is
// real: the session cookie, the bootstrap call, the SSE stream.
export async function startApp() {
  if (!webBuilt()) throw new Error(`the web app is not built: run "npm run build" (looked in ${WEB_DIST})`);
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-voice-'));
  const child = spawn(process.execPath, ['--no-warnings', '--import', 'tsx', 'src/index.ts'], {
    cwd: SERVER_DIR,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      FRIDAY_PORT: String(port),
      FRIDAY_DATA_DIR: path.join(dataDir, 'data'),
      FRIDAY_MEMORY_DIR: path.join(dataDir, 'memory'),
      FRIDAY_PROJECTS_DIR: path.join(dataDir, 'projects'),
      FRIDAY_WEB_DIST: WEB_DIST,
    },
  });
  let log = '';
  child.stdout.on('data', d => {
    log += d;
  });
  child.stderr.on('data', d => {
    log += d;
  });
  let exited = false;
  child.on('exit', () => {
    exited = true;
  });

  const url = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (exited) return;
    // A tsx server has a child of its own on Windows; the tree has to go.
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else child.kill('SIGTERM');
    await until(() => exited, 10_000, 100).catch(() => {});
  };

  try {
    await until(async () => {
      if (exited) throw new Error(`the server exited during boot:\n${log}`);
      const res = await fetch(`${url}/api/health`);
      return res.ok;
    }, 60_000);
    // First run: the owner account the app would ask for on its setup screen.
    const account = { email: 'voice@friday.test', name: 'Voice Test', password: 'voice-harness-password' };
    const res = await fetch(`${url}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(account),
    });
    if (!res.ok) throw new Error(`setup failed: ${res.status} ${await res.text()}`);
    const raw = res.headers.getSetCookie?.() ?? [];
    const session = raw.map(c => c.split(';')[0].split('=')).find(([name]) => name.startsWith('friday'));
    if (!session) throw new Error('the server did not set a session cookie');
    return { url, port, cookie: { name: session[0], value: session[1] }, stop, dataDir, log: () => log };
  } catch (err) {
    await stop();
    throw err;
  }
}

// One scenario: play `fixture` at the panel and hand back what the brain heard.
//
// The audio is played once (%noloop), starting when the engine opens the
// microphone, which is after the model has loaded - so the download is never
// part of the clock and the fixture's leading silence is always intact.
export async function runVoiceScenario(opts = {}) {
  const {
    fixture,
    replies = [],
    // Time left after the audio has finished for the last utterance to be
    // detected, transcribed and sent: the detector waits 1.1 s for silence, a
    // short clip takes about 2 s to transcribe on wasm, and the provider's pause
    // timer adds another 0.65 s.
    settleMs = 9_000,
    // The first run downloads the model; later runs read it from the profile.
    engineTimeoutMs = 180_000,
    outDir = VOICE_OUT_DIR,
    headless = process.env.FRIDAY_VOICE_HEADED !== '1',
    // "auto" would also pick tiny.en on a machine without WebGPU, but naming it
    // keeps every machine and CI on the same weights.
    model = 'tiny.en',
    onRequest,
  } = opts;

  const wav = fixturePath(fixture);
  const audioMs = wavDurationMs(wav);
  const profileDir = path.join(outDir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });

  const app = await startApp();
  const requests = [];
  const lines = [];
  const pageErrors = [];
  let context;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless,
      viewport: { width: 1280, height: 800 },
      baseURL: app.url,
      // The app's service worker would answer from its own cache and hide the
      // routes below; the panel does not need it.
      serviceWorkers: 'block',
      args: [
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        `--use-file-for-fake-audio-capture=${wav}%noloop`,
        '--autoplay-policy=no-user-gesture-required',
        '--disable-dev-shm-usage',
      ],
    });
    await context.addCookies([{ ...app.cookie, domain: '127.0.0.1', path: '/' }]);

    const t0 = Date.now();
    let index = 0;
    // One turn, recorded and answered from the canned replies. Both routes go
    // through here because they are the same turn: the app asks on the
    // streaming one (step 4.2) and falls back to the plain one for the second,
    // screenshot pass.
    const answer = body => {
      requests.push({ at: Date.now() - t0, ...body });
      const reply = replies[Math.min(index, replies.length - 1)] ?? {};
      index++;
      onRequest?.(body);
      return { session_id: 1, turn_id: 1000 + index, ...DEFAULT_REPLY, ...reply };
    };
    // The streaming route as the server writes it: the spoken prose first, as
    // one delta because a canned reply is one short sentence, then the turn
    // itself. Playwright's `**/api/assistant/say` does not match this path -
    // the glob has to end where the URL does - so it needs its own stub, and
    // without one the app reaches the harness's real assistant service.
    await context.route('**/api/assistant/say/stream', async route => {
      const result = answer(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body:
          `event: delta\ndata: ${JSON.stringify({ text: result.say })}\n\n` +
          `event: result\ndata: ${JSON.stringify(result)}\n\n`,
      });
    });
    await context.route('**/api/assistant/say', async route => {
      await route.fulfill({ json: answer(route.request().postDataJSON()) });
    });
    await context.route('**/api/assistant/session', route => route.fulfill({ json: { turns: [] } }));
    await context.route('**/api/assistant/prewarm', route => route.fulfill({ json: { ok: true } }));
    await context.route('**/api/assistant/end', route => route.fulfill({ json: { ok: true } }));
    await context.route('**/api/assistant/vocabulary*', route => route.fulfill({ json: { words: [] } }));

    const page = context.pages()[0] ?? (await context.newPage());
    // Chromium's own recognition exists in a browser and the app prefers it, but
    // it is the offline engine the desktop runs and the one this harness is for.
    // Taking the constructors away is what the desktop shell does in effect.
    await page.addInitScript(
      ([modelId]) => {
        delete globalThis.SpeechRecognition;
        delete globalThis.webkitSpeechRecognition;
        // A headless browser advertises WebGPU but has no adapter, and the failed
        // attempt leaves onnxruntime unable to fall back to wasm within the same
        // page. Saying up front that there is no GPU puts the engine straight on
        // the path CI runs anyway, and keeps every machine on the same numbers.
        Object.defineProperty(navigator, 'gpu', { get: () => undefined, configurable: true });
        try {
          localStorage.setItem('friday.voice.model', modelId);
        } catch {
          /* the first document has no storage */
        }
      },
      [model],
    );
    page.on('console', msg => {
      const text = msg.text();
      if (text.includes('[friday voice]')) lines.push({ at: Date.now() - t0, text });
    });
    page.on('pageerror', err => pageErrors.push(String(err?.message ?? err)));

    await page.goto('/');
    const orb = page.getByRole('button', { name: 'Open Friday assistant' });
    await orb.waitFor({ timeout: 30_000 });
    await orb.click();

    // "mode talk" is logged once the detector is running on a live microphone,
    // which is when Chromium starts feeding it the file.
    const micLine = await until(() => lines.find(l => /\bmode talk\b/.test(l.text)), engineTimeoutMs, 200).catch(() => {
      const status = lines.map(l => l.text).join('\n');
      throw new Error(`the voice engine never opened the microphone.\n${status}\n${pageErrors.join('\n')}`);
    });

    // The conversation lane loads only once talk mode starts (localSpeech.ts's
    // setMode, step 5.1), so on a fresh profile its weights and warmup are
    // still in flight while the fixture already plays. A segment waits for its
    // lane, so the request still goes out - but only if the settle window has
    // not closed first, which on a slow runner it had: the first scenario of a
    // job read zero requests while the later ones, on a warm profile, passed.
    // Waiting for the lane keeps that load out of the clock, as the wake
    // lane's always was; the clock itself still runs from when the microphone
    // opened, since that is when the file started playing.
    await until(() => lines.find(l => /\(talk\) ready on/.test(l.text)), engineTimeoutMs, 200).catch(() => {
      const status = lines.map(l => l.text).join('\n');
      throw new Error(`the conversation model never became ready.\n${status}\n${pageErrors.join('\n')}`);
    });
    const audioLeftMs = Math.max(0, micLine.at + audioMs - (Date.now() - t0));
    await sleep(audioLeftMs + settleMs);

    // "[friday voice] talk: "..." (1.2s audio, 310ms)" - what Whisper made of
    // each utterance, with the numbers the timing work in step 0.2 needs.
    const transcripts = lines
      .map(l => ({ line: l, m: /\b(talk|wake): "(.*)" \(([\d.]+)s audio, (\d+)ms\)$/.exec(l.text) }))
      .filter(x => x.m)
      .map(({ line, m }) => ({
        at: line.at,
        mode: m[1],
        text: m[2],
        audioSec: Number(m[3]),
        transcribeMs: Number(m[4]),
      }));

    return {
      requests,
      transcripts,
      lines: lines.map(l => l.text),
      pageErrors,
      audioMs,
      micAt: micLine.at,
      url: app.url,
    };
  } finally {
    await context?.close().catch(() => {});
    await app.stop();
  }
}
