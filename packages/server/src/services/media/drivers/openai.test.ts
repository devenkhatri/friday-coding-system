import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setSetting } from '../../../db.js';
import { MediaError, type DriverJob, type MediaCall } from '../types.js';
import { OPENAI_REGISTRY, openaiDriver, wavSeconds } from './openai.js';

// Fixtures are hand-made from OpenAI's documentation (no live call was made):
// see the URLs at the top of openai.ts.

const KEY = 'sk-test-SECRETKEY123456';
const FIX = path.join(import.meta.dirname, 'fixtures', 'openai');
const fixture = (name: string): string => fs.readFileSync(path.join(FIX, name), 'utf8');

let dir: string;
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openai-driver-'));
  setSetting('openai_api_key', KEY);
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  setSetting('openai_api_key', '');
  fs.rmSync(dir, { recursive: true, force: true });
});

const job = (call: MediaCall, model: string): DriverJob => ({ jobId: 1, dir, model, call });
const still = (aspect: '16:9' | '9:16' | '1:1' = '16:9'): DriverJob =>
  job({ kind: 'still', req: { prompt: 'a red door', aspect } }, 'gpt-image-2.5-flare');
const speech = (voice: string | null = null): DriverJob =>
  job({ kind: 'voice', req: { text: 'Hello there', voice } }, 'gpt-4o-mini-tts');

const json = (body: string, status = 200): Response =>
  new Response(body, { status, headers: { 'Content-Type': 'application/json' } });

function wav(seconds: number): Buffer {
  const rate = 48000;
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(rate, 28);
  return Buffer.concat([head, Buffer.alloc(rate * seconds)]);
}

function bodyOf(call: number): Record<string, unknown> {
  return JSON.parse(fetchMock.mock.calls[call][1]?.body as string) as Record<string, unknown>;
}

test('a still posts the exact request and saves the decoded png', async () => {
  fetchMock.mockResolvedValue(json(fixture('images-generation.json')));
  const out = await openaiDriver.start(still('9:16'));
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('https://api.openai.com/v1/images/generations');
  expect(init?.method).toBe('POST');
  expect(init?.headers).toEqual({ Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' });
  expect(bodyOf(0)).toEqual({
    model: 'gpt-image-2.5-flare',
    prompt: 'a red door',
    size: '1024x1536',
    n: 1,
    output_format: 'png',
  });
  if (out.status !== 'done') throw new Error('expected done');
  expect(out.mediaType).toBe('image/png');
  expect(out.seconds).toBeNull();
  expect(path.dirname(out.file)).toBe(dir);
  expect(fs.readFileSync(out.file).subarray(1, 4).toString()).toBe('PNG');
});

test('aspects map to the recommended sizes', async () => {
  fetchMock.mockImplementation(() => Promise.resolve(json(fixture('images-generation.json'))));
  await openaiDriver.start(still('16:9'));
  await openaiDriver.start(still('1:1'));
  expect([bodyOf(0).size, bodyOf(1).size]).toEqual(['1536x1024', '1024x1024']);
});

test('speech posts the exact request, defaults the voice, and reads the wav length', async () => {
  fetchMock.mockImplementation(() => Promise.resolve(new Response(new Uint8Array(wav(3)))));
  const out = await openaiDriver.start(speech());
  expect(fetchMock.mock.calls[0][0]).toBe('https://api.openai.com/v1/audio/speech');
  expect(bodyOf(0)).toEqual({
    model: 'gpt-4o-mini-tts',
    input: 'Hello there',
    voice: 'marin',
    response_format: 'wav',
  });
  if (out.status !== 'done') throw new Error('expected done');
  expect(out).toMatchObject({ mediaType: 'audio/wav', seconds: 3 });
  expect(path.basename(out.file)).toBe('openai-voice.wav');

  await openaiDriver.start(speech('cedar'));
  expect(bodyOf(1).voice).toBe('cedar');
  expect(wavSeconds(Buffer.from('nope'))).toBeNull();
});

const CASES: [string, string, number][] = [
  ['error-moderation.json', 'vendor_refused', 400],
  ['error-unauthorized.json', 'unauthorized', 401],
  ['error-credits.json', 'over_budget', 429],
  ['error-rate-limit.json', 'vendor_timeout', 429],
  ['error-bad-request.json', 'bad_request', 400],
  ['error-server.json', 'vendor_timeout', 500],
];

test.each(CASES)('%s maps to %s', async (file, code, status) => {
  fetchMock.mockResolvedValue(json(fixture(file), status));
  const err = await openaiDriver.start(still()).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(MediaError);
  expect((err as MediaError).code).toBe(code);
  expect((err as MediaError).message).not.toContain('SECRETKEY');
});

test('a network failure is a vendor timeout and a non-json error body still maps by status', async () => {
  fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
  await expect(openaiDriver.start(still())).rejects.toMatchObject({ code: 'vendor_timeout' });
  fetchMock.mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 502 }));
  await expect(openaiDriver.start(speech())).rejects.toMatchObject({ code: 'vendor_timeout' });
});

test('an empty answer is refused, not saved', async () => {
  fetchMock.mockResolvedValueOnce(json('{"data":[]}'));
  await expect(openaiDriver.start(still())).rejects.toMatchObject({ code: 'vendor_refused' });
});

test('clips and music are the seam unsupported code, with no request', async () => {
  const clip = job(
    { kind: 'clip', req: { prompt: 'x', seconds: 4, aspect: '16:9', resolution: null, image: null } },
    'sora',
  );
  const music = job({ kind: 'music', req: { prompt: 'x', seconds: 10, sound_effect: false } }, 'm');
  await expect(openaiDriver.start(clip)).rejects.toMatchObject({ code: 'no_provider' });
  await expect(openaiDriver.start(music)).rejects.toMatchObject({ code: 'no_provider' });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(openaiDriver.capabilities).toEqual(['still', 'voice']);
});

test('the key is never logged', async () => {
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  fetchMock.mockResolvedValue(json(fixture('error-unauthorized.json'), 401));
  await openaiDriver.start(still()).catch(() => undefined);
  const logged = [...err.mock.calls, ...out.mock.calls].map(c => String(c[0])).join('');
  err.mockRestore();
  out.mockRestore();
  expect(logged).toContain('openai media request failed');
  expect(logged).not.toContain('SECRETKEY');
});

test('connected follows the key, and start without one is unauthorized', async () => {
  expect(openaiDriver.connected()).toBe(true);
  setSetting('openai_api_key', '');
  expect(openaiDriver.connected()).toBe(false);
  await expect(openaiDriver.start(still())).rejects.toMatchObject({ code: 'unauthorized' });
});

test('test() lists models with the key and tells a bad key from a network failure', async () => {
  fetchMock.mockResolvedValueOnce(json(fixture('models.json')));
  expect(await openaiDriver.test()).toMatchObject({ ok: true });
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('https://api.openai.com/v1/models');
  expect(init?.method).toBe('GET');

  fetchMock.mockResolvedValueOnce(json(fixture('error-unauthorized.json'), 401));
  const bad = await openaiDriver.test();
  expect(bad.ok).toBe(false);
  expect(bad.message).not.toContain('SECRETKEY');

  fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
  expect((await openaiDriver.test()).message).toMatch(/could not be reached/);
});

test('registry rows cover stills and speech, all unconfirmed estimates', () => {
  expect(OPENAI_REGISTRY.map(r => [r.capability, r.model, r.confirmed])).toEqual([
    ['still', 'gpt-image-2.5-flare', false],
    ['still', 'gpt-image-2.5-sunburst', false],
    ['voice', 'gpt-4o-mini-tts', false],
  ]);
});
