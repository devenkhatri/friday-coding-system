import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setSetting } from '../../../db.js';
import { log } from '../../../log.js';
import { MediaError, type DriverJob, type MediaCall } from '../types.js';
import { ELEVENLABS_REGISTRY_ROWS, elevenLabsDriver } from './elevenlabs.js';

// Requests and responses follow the vendor documentation (cited in
// elevenlabs.ts); no test touches the network.

const KEY = 'sk_test_key_1234567890abcdef';
const FIX = path.join(import.meta.dirname, 'fixtures', 'elevenlabs');
const fixture = (name: string): string => fs.readFileSync(path.join(FIX, name), 'utf8');

let dir = '';
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
const logged: string[] = [];

beforeEach(() => {
  setSetting('elevenlabs_api_key', KEY);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eleven-'));
  fetchMock = vi.fn<typeof fetch>();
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
  setSetting('elevenlabs_api_key', '');
});

function job(model: string, call: MediaCall): DriverJob {
  return { jobId: 7, dir, model, call };
}
const voice = (v: string | null): MediaCall => ({ kind: 'voice', req: { text: 'Hello there', voice: v } });
const music = (seconds: number, sfx = false): MediaCall => ({
  kind: 'music',
  req: { prompt: 'warm piano', seconds, sound_effect: sfx },
});

// 128 kbit/s is 16000 bytes a second.
const mp3 = (seconds: number): Response => new Response(Buffer.alloc(seconds * 16_000, 1), { status: 200 });
const fail = (status: number, file: string): Response => new Response(fixture(file), { status });

function sent(i = 0): { url: string; init: RequestInit; body: Record<string, unknown> | null } {
  const [url, init] = fetchMock.mock.calls[i] as [string, RequestInit];
  return { url, init, body: typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null };
}

test('speech posts the documented request and saves the mp3 with its length', async () => {
  fetchMock.mockResolvedValueOnce(mp3(3));
  const out = await elevenLabsDriver.start(job('eleven_v4', voice('21m00Tcm4TlvDq8ikWAM')));
  const r = sent();
  assert.equal(r.url, 'https://api.elevenlabs.io/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM?output_format=mp3_44100_128');
  assert.equal(r.init.method, 'POST');
  assert.deepEqual(r.init.headers, { 'xi-api-key': KEY, 'Content-Type': 'application/json' });
  assert.deepEqual(r.body, { text: 'Hello there', model_id: 'eleven_v4' });
  assert.equal(out.status, 'done');
  if (out.status !== 'done') return;
  assert.equal(out.mediaType, 'audio/mpeg');
  assert.equal(out.seconds, 3);
  assert.equal(path.dirname(out.file), dir);
  assert.equal(fs.statSync(out.file).size, 48_000);
});

test('speech with no voice takes the first of the voices list', async () => {
  fetchMock.mockResolvedValueOnce(new Response(fixture('voices.json'), { status: 200 })).mockResolvedValueOnce(mp3(1));
  await elevenLabsDriver.start(job('eleven_multilingual_v2', voice(null)));
  assert.equal(sent(0).url, 'https://api.elevenlabs.io/v2/voices?page_size=1');
  assert.equal(sent(0).init.method, 'GET');
  assert.match(sent(1).url, /\/v1\/text-to-speech\/21m00Tcm4TlvDq8ikWAM\?/);
});

test('music sends the length in milliseconds, clamped to 3 s to 10 min', async () => {
  fetchMock.mockImplementation(() => Promise.resolve(mp3(1)));
  await elevenLabsDriver.start(job('music_v2_5', music(45)));
  const r = sent(0);
  assert.equal(r.url, 'https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128');
  assert.deepEqual(r.body, { prompt: 'warm piano', music_length_ms: 45_000, model_id: 'music_v2_5' });
  await elevenLabsDriver.start(job('music_v1', music(1)));
  assert.equal(sent(1).body?.music_length_ms, 3000);
  await elevenLabsDriver.start(job('music_v1', music(9999)));
  assert.equal(sent(2).body?.music_length_ms, 600_000);
});

test('a sound effect uses its own endpoint, model and 0.5 to 30 s range', async () => {
  fetchMock.mockImplementation(() => Promise.resolve(mp3(2)));
  const out = await elevenLabsDriver.start(job('anything', music(120, true)));
  const r = sent(0);
  assert.equal(r.url, 'https://api.elevenlabs.io/v1/sound-generation?output_format=mp3_44100_128');
  assert.deepEqual(r.body, { text: 'warm piano', duration_seconds: 30, model_id: 'eleven_text_to_sound_v2' });
  assert.equal(out.status === 'done' && path.basename(out.file), 'elevenlabs-sfx-7.mp3');
  await elevenLabsDriver.start(job('anything', music(0.1, true)));
  assert.equal(sent(1).body?.duration_seconds, 0.5);
});

test('each vendor failure maps to a seam code', async () => {
  const cases: [Response, string][] = [
    [fail(401, 'error-401.json'), 'unauthorized'],
    [fail(422, 'error-422.json'), 'bad_request'],
    [fail(400, 'error-policy.json'), 'vendor_refused'],
    [fail(401, 'error-quota.json'), 'vendor_refused'],
    [fail(429, 'error-429.json'), 'vendor_timeout'],
    [new Response('boom', { status: 503 }), 'vendor_timeout'],
  ];
  for (const [res, code] of cases) {
    fetchMock.mockResolvedValueOnce(res);
    await assert.rejects(
      elevenLabsDriver.start(job('eleven_v4', voice('v'))),
      (e: unknown) => e instanceof MediaError && e.code === code,
      code,
    );
  }
});

test('a network failure or timeout is vendor_timeout', async () => {
  fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
  await assert.rejects(
    elevenLabsDriver.start(job('eleven_v4', voice('v'))),
    (e: unknown) => e instanceof MediaError && e.code === 'vendor_timeout',
  );
  fetchMock.mockRejectedValueOnce(new DOMException('slow', 'TimeoutError'));
  await assert.rejects(
    elevenLabsDriver.start(job('eleven_v4', voice('v'))),
    (e: unknown) => e instanceof MediaError && /timed out/.test(e.message),
  );
});

test('an empty body is refused, and a missing key is unauthorized before any call', async () => {
  fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(0), { status: 200 }));
  await assert.rejects(
    elevenLabsDriver.start(job('eleven_v4', voice('v'))),
    (e: unknown) => e instanceof MediaError && e.code === 'vendor_refused',
  );
  setSetting('elevenlabs_api_key', '');
  assert.equal(elevenLabsDriver.connected(), false);
  await assert.rejects(
    elevenLabsDriver.start(job('eleven_v4', voice('v'))),
    (e: unknown) => e instanceof MediaError && e.code === 'unauthorized',
  );
  assert.equal(fetchMock.mock.calls.length, 1);
});

test('the key never appears in an error message or a log line', async () => {
  const echo = JSON.stringify({ detail: { status: 'bad', message: `bad request for key ${KEY}` } });
  fetchMock.mockResolvedValueOnce(new Response(echo, { status: 400 }));
  const err = await elevenLabsDriver.start(job('eleven_v4', voice('v'))).catch((e: unknown) => e as MediaError);
  assert.ok(err instanceof MediaError);
  assert.ok(!err.message.includes(KEY));
  assert.match(err.message, /\[redacted\]/);
  fetchMock.mockResolvedValueOnce(fail(401, 'error-401.json'));
  await elevenLabsDriver.test();
  fetchMock.mockRejectedValueOnce(new Error(`connect failed ${KEY}`));
  await elevenLabsDriver.start(job('eleven_v4', voice('v'))).catch(() => null);
  assert.ok(logged.length > 0);
  for (const line of logged) assert.ok(!line.includes(KEY));
});

test('test() reads the user with the key: ok, bad key, network, no key', async () => {
  fetchMock.mockResolvedValueOnce(new Response(fixture('user.json'), { status: 200 }));
  const ok = await elevenLabsDriver.test();
  assert.equal(sent().url, 'https://api.elevenlabs.io/v1/user');
  assert.deepEqual(sent().init.headers, { 'xi-api-key': KEY });
  assert.equal(ok.ok, true);
  assert.match(ok.message, /1200 of 100000/);
  fetchMock.mockResolvedValueOnce(fail(401, 'error-401.json'));
  assert.deepEqual(await elevenLabsDriver.test(), { ok: false, message: 'ElevenLabs rejected the key.' });
  fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
  const net = await elevenLabsDriver.test();
  assert.equal(net.ok, false);
  assert.match(net.message, /Could not reach/);
  setSetting('elevenlabs_api_key', '');
  assert.equal((await elevenLabsDriver.test()).ok, false);
  assert.equal(fetchMock.mock.calls.length, 3);
});

test('the driver and its registry rows agree', () => {
  assert.deepEqual([...elevenLabsDriver.capabilities], ['voice', 'music']);
  assert.equal(elevenLabsDriver.poll, undefined);
  const ids = ELEVENLABS_REGISTRY_ROWS.map(r => r.model);
  for (const id of ['eleven_v4', 'eleven_v4_turbo', 'music_v1', 'music_v2', 'music_v2_5', 'eleven_text_to_sound_v2']) {
    assert.ok(ids.includes(id), id);
  }
  assert.ok(ELEVENLABS_REGISTRY_ROWS.every(r => r.provider === 'elevenlabs' && !r.confirmed));
});
