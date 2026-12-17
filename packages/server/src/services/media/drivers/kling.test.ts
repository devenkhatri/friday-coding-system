import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setSetting } from '../../../db.js';
import { log } from '../../../log.js';
import { MediaError, VendorForgotError, type DriverJob, type MediaCall } from '../types.js';
import { KLING_REGISTRY_ROWS, klingDriver, signKlingJwt } from './kling.js';

// Requests and responses follow Kling's documentation (cited in kling.ts, from
// https://kling.ai/document-api/apiReference/commonInfo for authentication and
// .../model/textToVideo for the task shapes); no test touches the network.

const AK = 'test-access-key';
const SK = 'test-secret-key-0123456789';
const FIX = path.join(import.meta.dirname, 'fixtures', 'kling');
const fixture = (name: string): string => fs.readFileSync(path.join(FIX, name), 'utf8');
const TASK = 'task-abc-123456789';

let dir = '';
let fetchMock: ReturnType<typeof vi.fn>;
const logged: string[] = [];

beforeEach(() => {
  setSetting('kling_access_key', AK);
  setSetting('kling_secret_key', SK);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kling-'));
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  logged.length = 0;
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    vi.spyOn(log, level).mockImplementation((m: string, d?: unknown) => {
      logged.push(`${m} ${JSON.stringify(d ?? '')}`);
    });
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
  setSetting('kling_access_key', '');
  setSetting('kling_secret_key', '');
});

const json = (body: string, status = 200): Response =>
  new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
const clip = (over: Partial<Extract<MediaCall, { kind: 'clip' }>['req']> = {}): MediaCall => ({
  kind: 'clip',
  req: { prompt: 'a red kite over dunes', seconds: 5, aspect: '16:9', resolution: '720p', image: null, ...over },
});
const job = (call: MediaCall): DriverJob => ({ jobId: 3, dir, model: 'kling-v3', call });
const reqOf = (i: number): { url: string; init: RequestInit; headers: Record<string, string>; body: string } => {
  const [url, init] = fetchMock.mock.calls[i] as [string, RequestInit];
  return {
    url,
    init,
    headers: init.headers as Record<string, string>,
    body: typeof init.body === 'string' ? init.body : '',
  };
};
const errOf = async (p: Promise<unknown>): Promise<MediaError> => {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof MediaError, String(err));
    return err;
  }
  throw new Error('expected a MediaError');
};

test('the JWT matches a vector made independently with openssl, and decodes to the documented header and claims', () => {
  const token = signKlingJwt(AK, SK, 1759190400);
  assert.equal(
    token,
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJ0ZXN0LWFjY2Vzcy1rZXkiLCJleHAiOjE3NTkxOTIyMDAsIm5iZiI6MTc1OTE5MDM5NX0.lVYMnmpTluXakjWilOkp2v2DS7m98mFWU0Yvanivi48',
  );
  const [h, p, s] = token.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString()), { alg: 'HS256', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(p, 'base64url').toString()), {
    iss: AK,
    exp: 1759190400 + 1800,
    nbf: 1759190400 - 5,
  });
  const mac = crypto.createHmac('sha256', SK).update(`${h}.${p}`).digest('base64url');
  assert.equal(s, mac);
});

test('a text clip posts the documented body with a fresh Bearer token, and hands back the task id', async () => {
  fetchMock.mockResolvedValueOnce(json(fixture('create.json')));
  const out = await klingDriver.start(job(clip({ seconds: 5.4, resolution: '1080p', aspect: '9:16' })));
  assert.deepEqual(out, { status: 'running', vendorJobId: TASK });
  const r = reqOf(0);
  assert.equal(r.url, 'https://api.klingai.com/v1/videos/text2video');
  assert.equal(r.init.method, 'POST');
  assert.deepEqual(JSON.parse(r.body), {
    model_name: 'kling-v3',
    prompt: 'a red kite over dunes',
    mode: 'pro',
    duration: '5',
    aspect_ratio: '9:16',
  });
  const [h, p, s] = r.headers.Authorization.replace('Bearer ', '').split('.');
  assert.ok(r.headers.Authorization.startsWith('Bearer '));
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString()) as { iss: string; exp: number; nbf: number };
  assert.equal(claims.iss, AK);
  assert.equal(claims.exp - claims.nbf, 1805);
  assert.equal(s, crypto.createHmac('sha256', SK).update(`${h}.${p}`).digest('base64url'));
});

test('resolution picks the mode, and duration is clamped to what kling-v3 takes', async () => {
  for (let i = 0; i < 3; i++) fetchMock.mockResolvedValueOnce(json(fixture('create.json')));
  let n = 0;
  const body = async (c: MediaCall): Promise<{ mode: string; duration: string }> => {
    await klingDriver.start(job(c));
    return JSON.parse(reqOf(n++).body) as { mode: string; duration: string };
  };
  assert.deepEqual(
    [
      await body(clip({ resolution: '720p' })),
      await body(clip({ resolution: '4K', seconds: 60 })),
      await body(clip({ resolution: null, seconds: 1 })),
    ].map(b => [b.mode, b.duration]),
    [
      ['std', '5'],
      ['4k', '15'],
      ['std', '3'],
    ],
  );
  assert.equal((await errOf(klingDriver.start(job(clip({ resolution: '480p' }))))).code, 'bad_request');
});

test('an image clip uses image2video with the file as raw base64 and no aspect ratio', async () => {
  const img = path.join(dir, 'ref.png');
  fs.writeFileSync(img, Buffer.from([1, 2, 3, 4]));
  fetchMock.mockResolvedValueOnce(json(fixture('create.json')));
  await klingDriver.start(job(clip({ image: img })));
  const r = reqOf(0);
  assert.equal(r.url, 'https://api.klingai.com/v1/videos/image2video');
  assert.deepEqual(JSON.parse(r.body), {
    model_name: 'kling-v3',
    prompt: 'a red kite over dunes',
    mode: 'std',
    duration: '5',
    image: 'AQIDBA==',
  });
  assert.equal((await errOf(klingDriver.start(job(clip({ image: path.join(dir, 'gone.png') }))))).code, 'bad_request');
});

test('polling returns null while submitted or processing, then downloads the result without the token', async () => {
  const j = job(clip());
  fetchMock.mockResolvedValueOnce(json(fixture('query-processing.json')));
  assert.equal(await klingDriver.poll?.(j, TASK), null);
  assert.equal(reqOf(0).url, `https://api.klingai.com/v1/videos/text2video/${TASK}`);
  assert.equal(reqOf(0).init.method, 'GET');

  fetchMock.mockResolvedValueOnce(json(fixture('query-succeed.json')));
  fetchMock.mockResolvedValueOnce(new Response(Buffer.from('mp4-bytes')));
  const out = await klingDriver.poll?.(j, TASK);
  assert.equal(out?.status, 'done');
  if (out?.status !== 'done') return;
  assert.equal(out.mediaType, 'video/mp4');
  assert.equal(out.seconds, 5);
  assert.equal(fs.readFileSync(out.file, 'utf8'), 'mp4-bytes');
  assert.ok(out.file.startsWith(dir));
  const dl = reqOf(2);
  assert.equal(dl.url, 'https://cdn.klingai.example/out/clip.mp4');
  assert.equal((dl.init.headers as Record<string, string> | undefined)?.Authorization, undefined);
});

test('polling an image job queries image2video', async () => {
  fetchMock.mockResolvedValueOnce(json(fixture('query-processing.json')));
  await klingDriver.poll?.(job(clip({ image: '/x/ref.png' })), TASK);
  assert.equal(reqOf(0).url, `https://api.klingai.com/v1/videos/image2video/${TASK}`);
});

test('a failed task is a vendor refusal carrying Kling reason; an unknown task is forgotten', async () => {
  fetchMock.mockResolvedValueOnce(json(fixture('query-failed.json')));
  const e = await errOf(klingDriver.poll!(job(clip()), TASK));
  assert.equal(e.code, 'vendor_refused');
  assert.match(e.message, /safety review/);

  fetchMock.mockResolvedValueOnce(json('{"code":1203,"message":"task not found","request_id":"r"}', 400));
  await assert.rejects(klingDriver.poll!(job(clip()), TASK), VendorForgotError);
});

test('every documented failure maps onto a seam code', async () => {
  const cases: [number, number, string][] = [
    [401, 1002, 'unauthorized'],
    [401, 1004, 'unauthorized'],
    [403, 1103, 'unauthorized'],
    [429, 1101, 'vendor_refused'],
    [429, 1102, 'vendor_refused'],
    [400, 1301, 'vendor_refused'],
    [429, 1302, 'vendor_timeout'],
    [429, 1303, 'vendor_timeout'],
    [500, 5000, 'vendor_timeout'],
    [503, 5001, 'vendor_timeout'],
    [400, 1201, 'bad_request'],
    [400, 1200, 'bad_request'],
  ];
  for (const [status, code, want] of cases) {
    fetchMock.mockResolvedValueOnce(json(`{"code":${code},"message":"nope","request_id":"r"}`, status));
    assert.equal((await errOf(klingDriver.start(job(clip())))).code, want, `${status}/${code}`);
  }
  fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
  assert.equal((await errOf(klingDriver.start(job(clip())))).code, 'vendor_timeout');
  fetchMock.mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 502 }));
  assert.equal((await errOf(klingDriver.start(job(clip())))).code, 'vendor_timeout');
});

test('missing keys are unauthorized before any request, and only a clip is accepted', async () => {
  setSetting('kling_secret_key', '');
  assert.equal(klingDriver.connected(), false);
  assert.equal((await errOf(klingDriver.start(job(clip())))).code, 'unauthorized');
  assert.equal(fetchMock.mock.calls.length, 0);
  setSetting('kling_secret_key', SK);
  assert.equal(klingDriver.connected(), true);
  const voice: MediaCall = { kind: 'voice', req: { text: 'hi', voice: null } };
  assert.equal((await errOf(klingDriver.start(job(voice)))).code, 'no_provider');
});

test('keys and tokens never appear in an error message or a log line', async () => {
  const echo = `bad ${AK} ${SK} ${signKlingJwt(AK, SK)}`;
  fetchMock.mockResolvedValueOnce(json(JSON.stringify({ code: 1200, message: echo }), 400));
  const e = await errOf(klingDriver.start(job(clip())));
  fetchMock.mockResolvedValueOnce(json(JSON.stringify({ code: 1301, message: echo }), 400));
  const e2 = await errOf(klingDriver.start(job(clip())));
  fetchMock.mockResolvedValueOnce(
    json(JSON.stringify({ code: 0, data: { task_status: 'failed', task_status_msg: echo } })),
  );
  const e3 = await errOf(klingDriver.poll!(job(clip()), TASK));
  fetchMock.mockResolvedValueOnce(json(JSON.stringify({ code: 1002, message: echo }), 401));
  const t = await klingDriver.test();
  const all = [e.message, e2.message, e3.message, t.message, ...logged].join('\n');
  assert.ok(!all.includes(AK) && !all.includes(SK) && !/eyJ[A-Za-z0-9_-]{10,}/.test(all), all);
});

test('test() is a free authenticated list call that tells a bad key from a network failure', async () => {
  fetchMock.mockResolvedValueOnce(json(fixture('list-ok.json')));
  assert.deepEqual(await klingDriver.test(), { ok: true, message: 'Kling accepted the keys.' });
  const r = reqOf(0);
  assert.equal(r.url, 'https://api.klingai.com/v1/videos/text2video?pageNum=1&pageSize=1');
  assert.equal(r.init.method, 'GET');
  assert.equal(r.init.body, undefined);
  assert.ok(r.headers.Authorization.startsWith('Bearer eyJ'));

  fetchMock.mockResolvedValueOnce(json('{"code":1002,"message":"invalid","request_id":"r"}', 401));
  const bad = await klingDriver.test();
  assert.equal(bad.ok, false);
  assert.match(bad.message, /rejected the keys/);

  fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
  const down = await klingDriver.test();
  assert.equal(down.ok, false);
  assert.match(down.message, /could not be reached/);

  setSetting('kling_access_key', '');
  const none = await klingDriver.test();
  assert.equal(none.ok, false);
  assert.equal(fetchMock.mock.calls.length, 3);
});

test('the registry rows cover 720p, 1080p and 4k at the seen prices, none confirmed', () => {
  assert.deepEqual(
    KLING_REGISTRY_ROWS.map(r => [r.provider, r.capability, r.model, r.resolution, r.unit, r.price_usd, r.confirmed]),
    [
      ['kling', 'clip', 'kling-v3', '720p', 'second', 0.1764, false],
      ['kling', 'clip', 'kling-v3', '1080p', 'second', 0.2352, false],
      ['kling', 'clip', 'kling-v3', '4k', 'second', 0.441, false],
    ],
  );
});
