import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClipRequest } from '@friday/shared';
import { setSetting } from '../../../db.js';
import { GOOGLE_MODELS, googleDriver } from './google.js';
import { VendorForgotError, type DriverJob, type MediaCall, type MediaError } from '../types.js';

// No network: fetch is replaced by a recorder that answers from the hand-made
// JSON in fixtures/google, each written to match the shape Google documents.

const KEY = 'AIzaSyTESTKEY-1234567890abcdef';
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'google');
const fixture = (name: string): string => fs.readFileSync(path.join(FIX, name), 'utf8');

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}
let sent: Sent[] = [];
let answers: (() => Response)[] = [];
let dir = '';

const reply =
  (body: string | Uint8Array, status = 200) =>
  () =>
    new Response(body as BodyInit, { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  setSetting('gemini_api_key', KEY);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'google-driver-'));
  sent = [];
  answers = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit) => {
      sent.push({
        url,
        method: init.method ?? 'GET',
        headers: init.headers as Record<string, string>,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      const next = answers.shift();
      return next ? Promise.resolve(next()) : Promise.reject(new Error('unexpected request'));
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setSetting('gemini_api_key', '');
  fs.rmSync(dir, { recursive: true, force: true });
});

const clipReq = (over: Partial<ClipRequest> = {}): MediaCall => ({
  kind: 'clip',
  req: { prompt: 'a desk at dawn', seconds: 5, aspect: '16:9', resolution: null, image: null, ...over },
});
const job = (model: string, call: MediaCall): DriverJob => ({ jobId: 1, dir: path.join(dir, 'job'), model, call });
const OP = 'models/veo-3.1-generate-preview/operations/abc123def456';

async function fails(p: Promise<unknown>): Promise<MediaError> {
  try {
    await p;
  } catch (err) {
    return err as MediaError;
  }
  throw new Error('expected a failure');
}

// https://ai.google.dev/gemini-api/docs/veo : POST models/{id}:predictLongRunning
// with instances[].prompt and parameters, key in x-goog-api-key.
test('a clip starts a long-running operation with the documented request', async () => {
  answers.push(reply(fixture('veo-start.json')));
  const out = await googleDriver.start(job('veo-3.1-fast-generate-preview', clipReq()));
  assert.deepEqual(out, { status: 'running', vendorJobId: OP });
  assert.deepEqual(sent, [
    {
      url: 'https://generativelanguage.googleapis.com/v1beta/models/veo-3.1-fast-generate-preview:predictLongRunning',
      method: 'POST',
      headers: { 'x-goog-api-key': KEY, 'Content-Type': 'application/json' },
      body: {
        instances: [{ prompt: 'a desk at dawn' }],
        parameters: { aspectRatio: '16:9', resolution: '720p', durationSeconds: '6' },
      },
    },
  ]);
});

test('1080p and a reference image force 8 s, and a 1:1 clip is a bad request', async () => {
  answers.push(reply(fixture('veo-start.json')));
  const png = path.join(dir, 'ref.png');
  fs.writeFileSync(png, 'PNGDATA');
  await googleDriver.start(job('veo-3.1-generate-preview', clipReq({ resolution: '1080p', seconds: 4, image: png })));
  assert.deepEqual(sent[0].body, {
    instances: [{ prompt: 'a desk at dawn', image: { inlineData: { mimeType: 'image/png', data: 'UE5HREFUQQ==' } } }],
    parameters: { aspectRatio: '16:9', resolution: '1080p', durationSeconds: '8' },
  });
  const err = await fails(googleDriver.start(job('veo-3.1-generate-preview', clipReq({ aspect: '1:1' }))));
  assert.equal(err.code, 'bad_request');
  assert.equal(sent.length, 1);
});

// https://ai.google.dev/gemini-api/docs/veo : GET the operation until done, then
// download generatedSamples[0].video.uri with the key header.
test('polling returns null while running, then downloads the video to the job directory', async () => {
  const j = job('veo-3.1-generate-preview', clipReq({ seconds: 8 }));
  answers.push(reply(fixture('veo-op-running.json')));
  assert.equal(await googleDriver.poll!(j, OP), null);
  answers.push(reply(fixture('veo-op-done.json')), reply('MP4BYTES'));
  const out = await googleDriver.poll!(j, OP);
  assert.equal(out?.status, 'done');
  if (out?.status !== 'done') return;
  assert.equal(out.mediaType, 'video/mp4');
  assert.equal(out.seconds, 8);
  assert.equal(path.dirname(out.file), j.dir);
  assert.equal(fs.readFileSync(out.file, 'utf8'), 'MP4BYTES');
  assert.equal(sent[0].url, `https://generativelanguage.googleapis.com/v1beta/${OP}`);
  assert.equal(sent[2].url, 'https://generativelanguage.googleapis.com/v1beta/files/xyz789:download?alt=media');
  assert.equal(sent[2].headers['x-goog-api-key'], KEY);
});

test('a filtered clip is a vendor refusal and an unknown operation is forgotten', async () => {
  const j = job('veo-3.1-generate-preview', clipReq());
  answers.push(reply(fixture('veo-op-filtered.json')));
  const err = await fails(googleDriver.poll!(j, OP));
  assert.equal(err.code, 'vendor_refused');
  assert.match(err.message, /violate Google policy/);
  answers.push(reply('{"error":{"code":404,"message":"not found","status":"NOT_FOUND"}}', 404));
  await assert.rejects(googleDriver.poll!(j, OP), VendorForgotError);
});

// https://ai.google.dev/gemini-api/docs/image-generation : POST interactions with
// response_format { type: "image", aspect_ratio, image_size }.
test('a still posts an image interaction and saves the returned image', async () => {
  answers.push(reply(fixture('interaction-image.json')));
  const call: MediaCall = { kind: 'still', req: { prompt: 'a red door', aspect: '9:16' } };
  const out = await googleDriver.start(job('gemini-3.1-flash-image', call));
  assert.deepEqual(sent[0], {
    url: 'https://generativelanguage.googleapis.com/v1beta/interactions',
    method: 'POST',
    headers: { 'x-goog-api-key': KEY, 'Content-Type': 'application/json' },
    body: {
      model: 'gemini-3.1-flash-image',
      input: [{ type: 'text', text: 'a red door' }],
      response_format: { type: 'image', mime_type: 'image/png', aspect_ratio: '9:16', image_size: '1K' },
    },
  });
  assert.equal(out.status, 'done');
  if (out.status !== 'done') return;
  assert.equal(path.basename(out.file), 'google-still.png');
  assert.equal(fs.readFileSync(out.file, 'utf8'), 'PNGDATA');
});

// https://ai.google.dev/gemini-api/docs/speech-generation : 24 kHz 16-bit mono WAV,
// speech_config voice name.
test('a voice posts speech config and reports the duration of the WAV', async () => {
  answers.push(reply(fixture('interaction-voice.json')));
  const call: MediaCall = { kind: 'voice', req: { text: 'Hello there', voice: 'Puck' } };
  const out = await googleDriver.start(job('gemini-3.8-flash-tts', call));
  assert.deepEqual(sent[0].body, {
    model: 'gemini-3.8-flash-tts',
    input: [{ type: 'user_input', content: [{ type: 'text', text: 'Hello there' }] }],
    response_format: { type: 'audio', mime_type: 'audio/wav', sample_rate: 24000 },
    generation_config: { speech_config: [{ voice: 'Puck' }] },
  });
  assert.equal(out.status === 'done' && out.seconds, 1);
  assert.equal(out.status === 'done' && path.extname(out.file), '.wav');
});

// https://ai.google.dev/gemini-api/docs/music-generation : input is a prompt string,
// no duration parameter; the answer's audio block is MP3.
test('music steers length through the prompt, except on the fixed clip model', async () => {
  const call: MediaCall = { kind: 'music', req: { prompt: 'calm piano', seconds: 45, sound_effect: false } };
  answers.push(reply(fixture('interaction-music.json')), reply(fixture('interaction-music.json')));
  const out = await googleDriver.start(job('lyria-3.5', call));
  await googleDriver.start(job('lyria-3-clip-preview', call));
  assert.deepEqual(sent[0].body, { model: 'lyria-3.5', input: 'calm piano Make it about 45 seconds long.' });
  assert.deepEqual(sent[1].body, { model: 'lyria-3-clip-preview', input: 'calm piano' });
  assert.equal(out.status === 'done' && path.extname(out.file), '.mp3');
  assert.equal(out.status === 'done' && out.mediaType, 'audio/mpeg');
  const sfx: MediaCall = { kind: 'music', req: { prompt: 'door slam', seconds: 2, sound_effect: true } };
  assert.equal((await fails(googleDriver.start(job('lyria-3.5', sfx)))).code, 'bad_request');
});

test('an answer with no file is a refusal, naming a block reason when there is one', async () => {
  answers.push(
    reply('{"status":"completed","steps":[{"type":"model_output","content":[{"type":"text","text":"no"}]}]}'),
  );
  const call: MediaCall = { kind: 'still', req: { prompt: 'x', aspect: '1:1' } };
  const err = await fails(googleDriver.start(job('gemini-3.1-flash-image', call)));
  assert.equal(err.code, 'vendor_refused');
  answers.push(reply('{"promptFeedback":{"blockReason":"PROHIBITED_CONTENT"}}'));
  assert.match((await fails(googleDriver.start(job('gemini-3.1-flash-image', call)))).message, /PROHIBITED_CONTENT/);
});

test('HTTP errors map to the seam codes', async () => {
  const still: MediaCall = { kind: 'still', req: { prompt: 'x', aspect: '1:1' } };
  const cases: [string, number, string][] = [
    ['error-key.json', 400, 'unauthorized'],
    ['error-quota.json', 429, 'over_budget'],
    ['error-bad-argument.json', 400, 'bad_request'],
    ['error-unavailable.json', 503, 'vendor_timeout'],
  ];
  for (const [file, status, code] of cases) {
    answers.push(reply(fixture(file), status));
    assert.equal((await fails(googleDriver.start(job('gemini-3.1-flash-image', still)))).code, code, file);
  }
  answers.push(reply('{"error":{"code":403,"message":"denied","status":"PERMISSION_DENIED"}}', 403));
  assert.equal((await fails(googleDriver.start(job('gemini-3.1-flash-image', still)))).code, 'unauthorized');
  answers.push(reply('{"error":{"code":400,"message":"Blocked by safety filters","status":"INVALID_ARGUMENT"}}', 400));
  assert.equal((await fails(googleDriver.start(job('gemini-3.1-flash-image', still)))).code, 'vendor_refused');
  // a network failure is the vendor being down
  assert.equal((await fails(googleDriver.start(job('gemini-3.1-flash-image', still)))).code, 'vendor_timeout');
});

test('a failed operation is mapped from its error', async () => {
  const op = { done: true, error: { code: 429, message: 'quota', status: 'RESOURCE_EXHAUSTED' } };
  answers.push(reply(JSON.stringify(op)));
  assert.equal((await fails(googleDriver.poll!(job('veo-3.1-generate-preview', clipReq()), OP))).code, 'over_budget');
});

// https://ai.google.dev/api/models : GET /v1beta/models lists models.
test('test() lists one model, and tells a rejected key from an unreachable vendor', async () => {
  answers.push(reply(fixture('models-list.json')));
  assert.deepEqual(await googleDriver.test(), { ok: true, message: 'Google accepted the key.' });
  assert.equal(sent[0].url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1');
  assert.equal(sent[0].headers['x-goog-api-key'], KEY);
  answers.push(reply(fixture('error-key.json'), 400));
  assert.deepEqual(await googleDriver.test(), { ok: false, message: 'Google rejected the key.' });
  const down = await googleDriver.test();
  assert.equal(down.ok, false);
});

test('the key is never in a URL, a thrown message, or a log line', async () => {
  const seen: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk: string | Uint8Array) => {
      seen.push(String(chunk));
      return true;
    });
  }
  const echoing = `{"error":{"code":400,"message":"bad request for key ${KEY}","status":"INVALID_ARGUMENT"}}`;
  answers.push(reply(echoing, 400));
  const still: MediaCall = { kind: 'still', req: { prompt: 'x', aspect: '1:1' } };
  const messages = [(await fails(googleDriver.start(job('gemini-3.1-flash-image', still)))).message];
  vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error(`connect failed for ${KEY}`));
  messages.push((await fails(googleDriver.start(job('gemini-3.1-flash-image', still)))).message);
  messages.push((await googleDriver.test()).message);
  for (const text of [...messages, ...seen]) assert.ok(!text.includes(KEY), text);
  assert.ok(sent.every(s => !s.url.includes(KEY)));
});

test('it is connected only with a key, and its registry rows cover each capability', () => {
  assert.equal(googleDriver.connected(), true);
  setSetting('gemini_api_key', '');
  assert.equal(googleDriver.connected(), false);
  const caps = new Set(GOOGLE_MODELS.map(m => m.capability));
  assert.deepEqual([...caps].sort(), ['clip', 'music', 'still', 'voice']);
  assert.ok(GOOGLE_MODELS.every(m => m.provider === 'google' && m.seen === '2026-09-30'));
});
