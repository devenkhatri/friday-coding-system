import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setSetting } from '../../../db.js';
import { log } from '../../../log.js';
import { MediaError, VendorForgotError, type DriverJob, type MediaCall } from '../types.js';
import { RUNWAY_REGISTRY_ROWS, runwayDriver } from './runway.js';

// Requests and responses follow the vendor documentation, read 2026-09-30:
//   https://docs.dev.runwayml.com/ai-context.md   base URL, Bearer auth, X-Runway-Version 2024-11-06
//   https://docs.dev.runwayml.com/api.md          text_to_video, image_to_video, tasks, organization
//   https://docs.dev.runwayml.com/errors/errors.md and /errors/task-failures.md
//   https://docs.dev.runwayml.com/guides/pricing.md
// No test touches the network.

const KEY = 'key_test_1234567890abcdef';
const TASK = '17f20503-6c24-4c16-946b-35dbbce2af2f';
const FIX = path.join(import.meta.dirname, 'fixtures', 'runway');
const fixture = (name: string): string => fs.readFileSync(path.join(FIX, name), 'utf8');
const json = (name: string, status = 200): Response => new Response(fixture(name), { status });

let dir = '';
let fetchMock: ReturnType<typeof vi.fn>;
const logged: string[] = [];

beforeEach(() => {
  setSetting('runway_api_key', KEY);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runway-'));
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
  setSetting('runway_api_key', '');
});

type ClipReq = Extract<MediaCall, { kind: 'clip' }>['req'];
function clipCall(over: Partial<ClipReq> = {}): MediaCall {
  return {
    kind: 'clip',
    req: { prompt: 'a desk at dawn', seconds: 5, aspect: '16:9', resolution: null, image: null, ...over },
  };
}
const job = (model: string, call: MediaCall): DriverJob => ({ jobId: 7, dir, model, call });

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string> | undefined;
  body: Record<string, unknown> | null;
}
function sent(n = 0): Sent {
  const [url, init] = fetchMock.mock.calls[n] as [string, RequestInit | undefined];
  return {
    url,
    method: init?.method ?? 'GET',
    headers: init?.headers as Record<string, string> | undefined,
    body: init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null,
  };
}

async function rejects(p: Promise<unknown>): Promise<MediaError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof MediaError, String(err));
    return err;
  }
  throw new Error('expected a MediaError');
}

test('the registry rows are confirmed against the official pricing page', () => {
  assert.deepEqual(
    RUNWAY_REGISTRY_ROWS.map(r => [r.model, r.price_usd, r.confirmed, r.provider, r.capability]),
    [
      ['gen4.5', 0.12, true, 'runway', 'clip'],
      ['gen4_turbo', 0.05, true, 'runway', 'clip'],
    ],
  );
});

test('connected() follows the key; capabilities are clips only', () => {
  assert.equal(runwayDriver.connected(), true);
  setSetting('runway_api_key', '');
  assert.equal(runwayDriver.connected(), false);
  assert.deepEqual(runwayDriver.capabilities, ['clip']);
});

test('gen4.5 with no image posts text_to_video with the version header and returns the task id', async () => {
  fetchMock.mockResolvedValueOnce(json('create-task.json'));
  const out = await runwayDriver.start(job('gen4.5', clipCall()));
  assert.deepEqual(out, { status: 'running', vendorJobId: TASK });
  const s = sent();
  assert.equal(s.url, 'https://api.dev.runwayml.com/v1/text_to_video');
  assert.equal(s.method, 'POST');
  assert.deepEqual(s.headers, {
    Authorization: `Bearer ${KEY}`,
    'X-Runway-Version': '2024-11-06',
    'Content-Type': 'application/json',
  });
  assert.deepEqual(s.body, { model: 'gen4.5', promptText: 'a desk at dawn', ratio: '1280:720', duration: 5 });
});

test('a reference image posts image_to_video with a first-frame data URI, for either model', async () => {
  const img = path.join(dir, 'still.png');
  fs.writeFileSync(img, Buffer.from([1, 2, 3, 4]));
  for (const model of ['gen4.5', 'gen4_turbo']) {
    fetchMock.mockResolvedValueOnce(json('create-task.json'));
    await runwayDriver.start(job(model, clipCall({ image: img, aspect: '9:16', seconds: 4 })));
  }
  for (const [i, model] of ['gen4.5', 'gen4_turbo'].entries()) {
    const s = sent(i);
    assert.equal(s.url, 'https://api.dev.runwayml.com/v1/image_to_video');
    assert.deepEqual(s.body, {
      model,
      promptText: 'a desk at dawn',
      promptImage: [{ uri: 'data:image/png;base64,AQIDBA==', position: 'first' }],
      ratio: '720:1280',
      duration: 4,
    });
  }
});

test('gen4_turbo has no text-to-video: no image is a bad request and nothing is sent', async () => {
  const err = await rejects(runwayDriver.start(job('gen4_turbo', clipCall())));
  assert.equal(err.code, 'bad_request');
  assert.match(err.message, /still only/);
  assert.equal(fetchMock.mock.calls.length, 0);
});

test('requests outside the model limits are bad requests before any call', async () => {
  fs.writeFileSync(path.join(dir, 'still.gif'), Buffer.from([1]));
  const cases: [Partial<ClipReq>, RegExp][] = [
    [{ seconds: 1 }, /2 to 10/],
    [{ seconds: 11 }, /2 to 10/],
    [{ prompt: 'x'.repeat(1001) }, /1000 characters/],
    [{ aspect: '1:1' }, /16:9 or 9:16/],
    [{ image: path.join(dir, 'nope.png') }, /could not be read/],
    [{ image: path.join(dir, 'still.gif') }, /PNG, JPEG, or WebP/],
  ];
  for (const [over, re] of cases) {
    const err = await rejects(runwayDriver.start(job('gen4.5', clipCall(over))));
    assert.equal(err.code, 'bad_request');
    assert.match(err.message, re);
  }
  assert.equal(fetchMock.mock.calls.length, 0);
});

test('an oversized reference image is refused', async () => {
  const img = path.join(dir, 'big.jpg');
  fs.writeFileSync(img, Buffer.alloc(3_800_000, 1));
  const err = await rejects(runwayDriver.start(job('gen4.5', clipCall({ image: img }))));
  assert.equal(err.code, 'bad_request');
  assert.match(err.message, /too large/);
});

test('1:1 works with an image (960:960 is an image_to_video ratio)', async () => {
  const img = path.join(dir, 'a.webp');
  fs.writeFileSync(img, Buffer.from([9]));
  fetchMock.mockResolvedValueOnce(json('create-task.json'));
  await runwayDriver.start(job('gen4_turbo', clipCall({ image: img, aspect: '1:1' })));
  assert.equal(sent().body?.ratio, '960:960');
});

test('start errors map to the seam codes and never carry the key', async () => {
  const echo = new Response(JSON.stringify({ error: `bad ${KEY} here` }), { status: 400 });
  const cases: [Response | Error, string][] = [
    [new Response('{}', { status: 401 }), 'unauthorized'],
    [echo, 'bad_request'],
    [json('error-400.json', 400), 'bad_request'],
    [json('error-400-credits.json', 400), 'over_budget'],
    [new Response('{}', { status: 402 }), 'over_budget'],
    [new Response('{}', { status: 429 }), 'vendor_timeout'],
    [new Response('{}', { status: 503 }), 'vendor_timeout'],
    [new TypeError(`fetch failed for ${KEY}`), 'vendor_timeout'],
  ];
  for (const [answer, code] of cases) {
    if (answer instanceof Error) fetchMock.mockRejectedValueOnce(answer);
    else fetchMock.mockResolvedValueOnce(answer);
    const err = await rejects(runwayDriver.start(job('gen4.5', clipCall())));
    assert.equal(err.code, code);
    assert.ok(!err.message.includes(KEY), err.message);
  }
});

test('a missing key is unauthorized, and an answer with no task id is a refusal', async () => {
  fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
  assert.equal((await rejects(runwayDriver.start(job('gen4.5', clipCall())))).code, 'vendor_refused');
  setSetting('runway_api_key', '');
  assert.equal((await rejects(runwayDriver.start(job('gen4.5', clipCall())))).code, 'unauthorized');
});

test('polling: queued and running tasks answer null; each poll is a GET with the headers', async () => {
  for (const name of ['task-pending.json', 'task-throttled.json', 'task-running.json']) {
    fetchMock.mockResolvedValueOnce(json(name));
    assert.equal(await runwayDriver.poll!(job('gen4.5', clipCall()), TASK), null);
  }
  const s = sent(0);
  assert.equal(s.url, `https://api.dev.runwayml.com/v1/tasks/${TASK}`);
  assert.equal(s.method, 'GET');
  assert.equal(s.headers?.['X-Runway-Version'], '2024-11-06');
  assert.equal(s.headers?.Authorization, `Bearer ${KEY}`);
});

test('polling: transient trouble is asked again, an unknown task is forgotten', async () => {
  fetchMock.mockResolvedValueOnce(new Response('{}', { status: 429 }));
  fetchMock.mockResolvedValueOnce(new Response('{}', { status: 502 }));
  fetchMock.mockRejectedValueOnce(new TypeError('socket hang up'));
  for (let i = 0; i < 3; i++) assert.equal(await runwayDriver.poll!(job('gen4.5', clipCall()), TASK), null);
  fetchMock.mockResolvedValueOnce(new Response('{}', { status: 404 }));
  await assert.rejects(runwayDriver.poll!(job('gen4.5', clipCall()), TASK), VendorForgotError);
  fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }));
  assert.equal((await rejects(runwayDriver.poll!(job('gen4.5', clipCall()), TASK))).code, 'unauthorized');
});

test('a succeeded task is downloaded without credentials, into the job dir, with the real cost', async () => {
  const bytes = Buffer.from('mp4-bytes');
  fetchMock.mockResolvedValueOnce(json('task-succeeded.json'));
  fetchMock.mockResolvedValueOnce(new Response(bytes, { status: 200 }));
  const out = await runwayDriver.poll!(job('gen4.5', clipCall()), TASK);
  assert.ok(out && out.status === 'done');
  assert.equal(out.mediaType, 'video/mp4');
  assert.equal(out.seconds, 5);
  assert.equal(out.costUsd, 0.6);
  assert.equal(path.dirname(out.file), dir);
  assert.deepEqual(fs.readFileSync(out.file), bytes);
  const d = sent(1);
  assert.equal(d.url, 'https://dnznrvs05pmza.cloudfront.net/runway-output/clip.mp4?_jwt=abc');
  assert.equal(d.headers, undefined);
});

test('download failures and an empty output are mapped', async () => {
  fetchMock.mockResolvedValueOnce(json('task-succeeded.json'));
  fetchMock.mockResolvedValueOnce(new Response('gone', { status: 403 }));
  assert.equal((await rejects(runwayDriver.poll!(job('gen4.5', clipCall()), TASK))).code, 'vendor_timeout');
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ status: 'SUCCEEDED', output: [] }), { status: 200 }));
  assert.equal((await rejects(runwayDriver.poll!(job('gen4.5', clipCall()), TASK))).code, 'vendor_refused');
});

test('failed tasks map by failureCode', async () => {
  const cases: [string, string][] = [
    ['task-failed-safety.json', 'vendor_refused'],
    ['task-failed-bad-output.json', 'vendor_refused'],
    ['task-failed-asset.json', 'bad_request'],
    ['task-failed-internal.json', 'vendor_timeout'],
    ['task-cancelled.json', 'vendor_refused'],
  ];
  for (const [name, code] of cases) {
    fetchMock.mockResolvedValueOnce(json(name));
    const err = await rejects(runwayDriver.poll!(job('gen4.5', clipCall()), TASK));
    assert.equal(err.code, code, name);
  }
  fetchMock.mockResolvedValueOnce(json('task-failed-safety.json'));
  const err = await rejects(runwayDriver.poll!(job('gen4.5', clipCall()), TASK));
  assert.match(err.message, /SAFETY\.INPUT\.TEXT/);
});

test('test() reads the organization and reports the balance; a bad key and a network failure differ', async () => {
  fetchMock.mockResolvedValueOnce(json('organization.json'));
  const ok = await runwayDriver.test();
  assert.equal(ok.ok, true);
  assert.match(ok.message, /250 credits \(\$2\.50\)/);
  const s = sent();
  assert.equal(s.url, 'https://api.dev.runwayml.com/v1/organization');
  assert.equal(s.method, 'GET');
  assert.equal(s.headers?.['X-Runway-Version'], '2024-11-06');

  fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }));
  const bad = await runwayDriver.test();
  assert.equal(bad.ok, false);
  assert.match(bad.message, /rejected the API key/);

  fetchMock.mockRejectedValueOnce(new TypeError(`getaddrinfo ${KEY}`));
  const net = await runwayDriver.test();
  assert.equal(net.ok, false);
  assert.match(net.message, /could not be reached/);
  assert.ok(!net.message.includes(KEY));

  setSetting('runway_api_key', '');
  assert.equal((await runwayDriver.test()).ok, false);
});

test('the key never reaches a log line', async () => {
  fetchMock.mockRejectedValueOnce(new TypeError(`socket ${KEY}`));
  await runwayDriver.poll!(job('gen4.5', clipCall()), TASK);
  assert.ok(logged.length > 0);
  assert.ok(!logged.some(l => l.includes(KEY)), logged.join('\n'));
});
