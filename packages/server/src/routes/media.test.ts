import { test, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { many, one, run as dbRun, setSetting } from '../db.js';
import { ROOT } from '../env.js';
import { mediaRouter } from './media.js';
import * as media from '../services/media.js';
import { fakeDriver } from '../services/media/drivers/fake.js';
import { stageMediaEnv } from '../services/runner/stageMediaEnv.js';
import {
  cleanupProject,
  makeMediaJob,
  makeOwner,
  makeProject,
  makeRepo,
  makeRun,
  makeTask,
  startTestApp,
  type TestApp,
} from '../test/fixtures.js';

// The media seam end to end (docs/video-plan.md, Sub-project 4, step 14): the
// real friday-media shim, run as a child process from inside a run's worktree,
// against the real route and the Fake driver, authenticated by a real run
// token. No network beyond this machine's loopback.

vi.setConfig({ testTimeout: 30_000 });

const SHIM = path.join(ROOT, 'packages', 'server', 'bin', 'friday-media.mjs');
const VIDEO_DEF = { name: 'Video', target: 'video', stages: [{ id: 'produce' }] };
const KEYS = { gemini_api_key: 'AIzaSyTESTKEYnever-leaves-1234', elevenlabs_api_key: 'sk_eleven_TESTKEY_5678' };
const DRY_RUN = {
  footage: { provider: 'fake', model: 'fake-clip' },
  stills: { provider: 'fake', model: 'fake-still' },
  voice: { provider: 'fake', model: 'fake-voice' },
  music: { provider: 'fake', model: 'fake-music' },
  budget_usd: 10,
};

let app: TestApp;
let projectId = 0;
let taskId = 0;
let runId = 0;
let token = '';
let worktree = '';
// Every body any request in this file got back, for the key check at the end.
const bodies: string[] = [];

beforeAll(async () => {
  app = await startTestApp(mediaRouter);
  for (const [k, v] of Object.entries(KEYS)) setSetting(k, v);
});

afterAll(async () => {
  await app.close();
  for (const k of Object.keys(KEYS)) setSetting(k, '');
  const all = bodies.join('\n');
  for (const v of Object.values(KEYS)) assert.ok(!all.includes(v), 'a provider key reached a response');
});

beforeEach(() => {
  const owner = makeOwner().id;
  projectId = makeProject({ owner, video: DRY_RUN }).id;
  worktree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'media-wt-')));
  const repo = makeRepo(projectId, { name: 'Video workspace', path: worktree }).id;
  taskId = makeTask(projectId, { title: 'Launch video' }).id;
  runId = makeRun(taskId, projectId, repo, { status: 'running', workflowDef: VIDEO_DEF, worktree }).id;
  token = media.issueRunToken(runId)!;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await media.settleAll();
  cleanupProject(projectId);
  fs.rmSync(worktree, { recursive: true, force: true });
});

interface ShimOutcome {
  code: number;
  out: Record<string, unknown>;
}

function shim(args: string[], env: Record<string, string> = {}): Promise<ShimOutcome> {
  return new Promise(resolve => {
    execFile(
      process.execPath,
      [SHIM, ...args],
      {
        cwd: worktree,
        env: {
          ...process.env,
          FRIDAY_API_URL: app.baseUrl,
          FRIDAY_RUN_TOKEN: token,
          FRIDAY_STAGE_ID: 'produce',
          ...env,
        },
      },
      (err, stdout) => {
        bodies.push(stdout);
        resolve({ code: err ? Number(err.code ?? 1) : 0, out: JSON.parse(stdout.trim()) as Record<string, unknown> });
      },
    );
  });
}

async function post(kind: string, body: unknown, auth: string | null = `Bearer ${token}`) {
  const res = await fetch(`${app.baseUrl}/api/media/${kind}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  bodies.push(text);
  return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
}

const jobs = () => many<any>('SELECT * FROM media_jobs WHERE run_id = ? ORDER BY id', runId);

test('a still, a clip, a voiceover and a sound effect come back through the shim as real files and task evidence', async () => {
  const still = await shim(['still', '--prompt', 'the logo on white', '--out', 'media/s1.png', '--scene', '01']);
  const clip = await shim(['clip', '--prompt', 'a desk', '--seconds', '4', '--aspect', '9:16', '--out', 'media/s2']);
  const voice = await shim(['voice', '--text', 'Meet Friday, your AI workplace.', '--out', 'media/vo.mp3']);
  const sfx = await shim([
    'music',
    '--prompt',
    'a soft whoosh',
    '--seconds',
    '2',
    '--sfx',
    '--out',
    'media/whoosh.wav',
  ]);

  const head = (f: unknown, n: number) => fs.readFileSync(String(f)).subarray(0, n).toString('latin1');
  const rows = jobs();
  const evidence = many<any>(`SELECT * FROM attachments WHERE owner_kind = 'task' AND owner_id = ?`, taskId);
  assert.deepEqual(
    {
      codes: [still.code, clip.code, voice.code, sfx.code],
      still: [still.out.file, still.out.provider, still.out.model, still.out.cost_usd, still.out.cached],
      png: head(still.out.file, 4),
      clip: [clip.out.file, clip.out.seconds, head(clip.out.file, 8).slice(4)],
      // Asked for .mp3, made a WAV: the file keeps what it really is.
      voice: [voice.out.file, head(voice.out.file, 4)],
      sfx: [sfx.out.model, sfx.out.seconds],
      rows: rows.map(r => [r.kind, r.status, r.stage_id, r.cost_usd, r.attachment_id != null]),
      scene: rows[0].scene,
      evidence: evidence.map(a => [a.kind, a.run_id, a.stage_id, a.set_id]),
    },
    {
      codes: [0, 0, 0, 0],
      still: [path.join(worktree, 'media', 's1.png'), 'fake', 'fake-still', 0, false],
      png: '\x89PNG',
      clip: [path.join(worktree, 'media', 's2.mp4'), 4, 'ftyp'],
      voice: [path.join(worktree, 'media', 'vo.wav'), 'RIFF'],
      sfx: ['fake-sfx', 2],
      rows: [
        ['still', 'done', 'produce', 0, true],
        ['clip', 'done', 'produce', 0, true],
        ['voice', 'done', 'produce', 0, true],
        ['music', 'done', 'produce', 0, true],
      ],
      scene: '01',
      evidence: Array.from({ length: 4 }, () => ['evidence', runId, 'produce', null]),
    },
  );
});

test('the same request again is served from the cache: no driver call, nothing charged', async () => {
  const start = vi.spyOn(fakeDriver, 'start');
  const first = await shim(['still', '--prompt', 'a sunrise', '--out', 'media/a.png']);
  const second = await shim(['still', '--prompt', 'a sunrise', '--out', 'media/b.png', '--scene', '07']);
  const third = await shim(['still', '--prompt', 'a sunset', '--out', 'media/c.png']);

  assert.deepEqual(
    {
      calls: start.mock.calls.length,
      cached: [first.out.cached, second.out.cached, third.out.cached],
      cost: second.out.cost_usd,
      sameBytes: fs.readFileSync(String(first.out.file)).equals(fs.readFileSync(String(second.out.file))),
      rows: jobs().map(r => [r.cached, r.cost_usd, r.estimate_usd]),
    },
    {
      calls: 2,
      cached: [false, true, false],
      cost: 0,
      sameBytes: true,
      rows: [
        [0, 0, 0],
        [1, 0, 0],
        [0, 0, 0],
      ],
    },
  );
});

test('a run that has spent its budget is refused with over_budget before any vendor is asked', async () => {
  makeMediaJob(projectId, taskId, { runId, cost: 9.5 });
  makeMediaJob(projectId, taskId, { runId, status: 'running', estimate: 0.75 });
  const start = vi.spyOn(fakeDriver, 'start');

  const refused = await shim(['still', '--prompt', 'one more', '--out', 'media/x.png']);

  assert.deepEqual(
    { code: refused.code, error: refused.out.code, calls: start.mock.calls.length, spent: media.runSpend(runId) },
    { code: 1, error: 'over_budget', calls: 0, spent: 10.25 },
  );
  assert.match(String(refused.out.error), /\$10\.25 of its \$10\.00 media budget/);
});

test('the budget counts a priced estimate from the registry against what the run has committed', () => {
  const veo = media.lookup('google', 'clip', 'veo-3.1-fast-generate-preview', '1080p');
  const est = media.estimate(veo, {
    kind: 'clip',
    req: { prompt: 'x', seconds: 8, aspect: '16:9', resolution: '1080p', image: null },
  });
  makeMediaJob(projectId, taskId, { runId, cost: 9.5 });

  assert.equal(est, 0.96);
  assert.throws(
    () => media.checkBudget(runId, est, 10),
    (e: any) => e.code === 'over_budget' && e.status === 402,
  );
  assert.doesNotThrow(() => media.checkBudget(runId, est, 10.5));
});

test('a wrong token, a missing one, an ended run and a code run are all refused as unauthorized', async () => {
  const still = { prompt: 'x', aspect: '16:9', out: 'media/x.png' };
  const missing = await post('still', still, null);
  const wrong = await post('still', still, 'Bearer not-a-real-token-at-all-000000');

  const codeRun = makeRun(taskId, projectId, null, { status: 'running', workflowDef: { stages: [] }, worktree }).id;
  const codeToken = media.issueRunToken(codeRun)!;
  const codeRefused = await post('still', still, `Bearer ${codeToken}`);

  dbRun('UPDATE runs SET status = ? WHERE id = ?', 'done', runId);
  const ended = await post('still', still);

  assert.deepEqual(
    [missing, wrong, codeRefused, ended].map(r => [r.status, r.body.code]),
    Array.from({ length: 4 }, () => [401, 'unauthorized']),
  );
});

test('the token is nulled once the run has ended, and kept while it only waits', () => {
  dbRun('UPDATE runs SET status = ? WHERE id = ?', 'waiting', runId);
  media.revokeIfEnded(runId);
  const whileWaiting = one<any>('SELECT token FROM runs WHERE id = ?', runId).token;
  assert.equal(media.issueRunToken(runId), token, 'issuing again keeps the same token');

  dbRun('UPDATE runs SET status = ? WHERE id = ?', 'done', runId);
  media.revokeIfEnded(runId);

  assert.deepEqual([whileWaiting, one<any>('SELECT token FROM runs WHERE id = ?', runId).token], [token, null]);
});

test('an output path outside the worktree is refused, and so is a reference image outside it', async () => {
  const outside = path.join(os.tmpdir(), 'friday-media-escape.png');
  const escapes = await post('still', { prompt: 'x', aspect: '16:9', out: '../escape.png' });
  const absolute = await post('still', { prompt: 'x', aspect: '16:9', out: outside });
  const intoGit = await post('still', { prompt: 'x', aspect: '16:9', out: '.git/hooks/x.png' });
  const image = await post('clip', { prompt: 'x', seconds: 2, aspect: '16:9', out: 'm/c.mp4', image: outside });

  assert.deepEqual(
    [escapes, absolute, intoGit, image].map(r => [r.status, r.body.code]),
    Array.from({ length: 4 }, () => [400, 'bad_request']),
  );
  assert.equal(fs.existsSync(outside), false);
  assert.equal(jobs().length, 0);
});

test('with no provider chosen, or one that is not connected, the answer is no_provider', async () => {
  dbRun('UPDATE projects SET video = NULL WHERE id = ?', projectId);
  const none = await post('voice', { text: 'hello', out: 'media/v.wav' });
  const google = await post('clip', { prompt: 'x', seconds: 2, aspect: '16:9', out: 'm/c.mp4', provider: 'runway' });
  const flagged = await shim(['voice', '--text', 'hello', '--out', 'media/v.wav', '--provider', 'fake']);

  assert.deepEqual(
    [none.status, none.body.code, google.status, google.body.code, flagged.code, flagged.out.model],
    [422, 'no_provider', 422, 'no_provider', 0, 'fake-voice'],
  );
  // The message names the provider the way Settings does, not by its id.
  assert.match(String(google.body.error), /^Runway is not connected/);
});

test('a vendor error that echoes a key is scrubbed, and the stage environment carries the token but no key', async () => {
  vi.spyOn(fakeDriver, 'start').mockRejectedValueOnce(
    new Error(`403 from https://vendor.example/v1?key=${KEYS.gemini_api_key}`),
  );
  const refused = await post('still', { prompt: 'x', aspect: '16:9', out: 'media/k.png' });
  const run = one<any>('SELECT * FROM runs WHERE id = ?', runId);
  const env = stageMediaEnv(run, 'produce');
  const envText = JSON.stringify(env);

  assert.deepEqual(
    {
      status: refused.status,
      code: refused.body.code,
      scrubbed: String(refused.body.error).includes('[redacted]'),
      env: [
        env.FRIDAY_RUN_TOKEN === token,
        env.FRIDAY_STAGE_ID,
        /^http:\/\/127\.0\.0\.1:\d+$/.test(env.FRIDAY_API_URL),
      ],
      keyInEnv: Object.values(KEYS).some(k => envText.includes(k)),
      codeRunEnv: stageMediaEnv({ ...run, workflow_def: '{}' }, 'produce'),
    },
    {
      status: 422,
      code: 'vendor_refused',
      scrubbed: true,
      env: [true, 'produce', true],
      keyInEnv: false,
      codeRunEnv: {},
    },
  );
});

test('a job is followed only by the run that asked for it', async () => {
  const done = await shim(['still', '--prompt', 'x', '--out', 'media/x.png']);
  const other = makeRun(taskId, projectId, null, { status: 'running', workflowDef: VIDEO_DEF, worktree }).id;
  const otherToken = media.issueRunToken(other)!;
  const res = await fetch(`${app.baseUrl}/api/media/jobs/${String(done.out.job_id)}`, {
    headers: { authorization: `Bearer ${otherToken}` },
  });
  const mine = await fetch(`${app.baseUrl}/api/media/jobs/${String(done.out.job_id)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const body = (await mine.json()) as Record<string, unknown>;

  assert.deepEqual([res.status, mine.status, body.file], [400, 200, done.out.file]);
});
