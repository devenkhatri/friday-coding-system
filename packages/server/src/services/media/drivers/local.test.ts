import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setSetting } from '../../../db.js';
import { MediaError, VendorForgotError, type DriverJob, type MediaCall } from '../types.js';
import { LOCAL_MODELS, localDriver } from './local.js';
import { wanFrames } from './local/workflows.js';

// The Local driver against recorded ComfyUI and speech-server responses; no
// network. Fixtures follow the documented shapes:
// https://docs.comfy.org/development/comfyui-server/comms_routes (POST /prompt,
// /history, /view, /queue, /object_info) and Kokoro-FastAPI's OpenAI-compatible
// https://github.com/remsky/Kokoro-FastAPI (/v1/audio/speech, /v1/audio/voices).

const FIX = path.join(import.meta.dirname, 'fixtures', 'local');
const fixture = (name: string): string => fs.readFileSync(path.join(FIX, name), 'utf8');
const PID = 'b1c2d3e4-0000-4000-8000-000000000001';
const COMFY = 'http://127.0.0.1:8188';
const SPEECH = 'http://127.0.0.1:8880';

interface Sent {
  url: string;
  method: string;
  body: string | null;
}
type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

let sent: Sent[] = [];
let handler: Handler = () => new Response('', { status: 404 });
let dir = '';

const jsonRes = (text: string, status = 200): Response =>
  new Response(text, { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  sent = [];
  handler = () => new Response('', { status: 404 });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-local-'));
  setSetting('comfyui_url', `${COMFY}/`);
  setSetting('local_speech_url', `${SPEECH}/v1`);
  vi.stubGlobal('fetch', (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    sent.push({
      url: String(input),
      method: init.method ?? 'GET',
      body: typeof init.body === 'string' ? init.body : null,
    });
    return Promise.resolve(handler(url, init));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

function job(call: MediaCall, model: string): DriverJob {
  return { jobId: 7, dir, model, call };
}
const clip = (over: Partial<Extract<MediaCall, { kind: 'clip' }>['req']> = {}): MediaCall => ({
  kind: 'clip',
  req: { prompt: 'a hedgehog in a party hat', seconds: 5, aspect: '16:9', resolution: null, image: null, ...over },
});
const still: MediaCall = { kind: 'still', req: { prompt: 'a lighthouse at dusk', aspect: '9:16' } };

function workflowSent(): Record<string, { class_type: string; inputs: Record<string, unknown> }> {
  const post = sent.find(s => s.url === `${COMFY}/prompt`);
  assert.ok(post?.body, 'a workflow was posted to /prompt');
  const parsed = JSON.parse(post.body) as {
    prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
  };
  return parsed.prompt;
}

test('the registry rows for Local are free', () => {
  assert.equal(LOCAL_MODELS.length, 4);
  assert.ok(LOCAL_MODELS.every(m => m.provider === 'local' && m.price_usd === 0));
});

test('a clip posts the Wan workflow with prompt, seed, size, length and fps injected', async () => {
  handler = () => jsonRes(fixture('prompt-ok.json'));
  const out = await localDriver.start(job(clip(), 'wan2.2-ti2v-5b'));
  assert.deepEqual(out, { status: 'running', vendorJobId: PID });
  const wf = workflowSent();
  assert.equal(wf['6'].inputs.text, 'a hedgehog in a party hat');
  assert.equal(wf['55'].inputs.width, 1280);
  assert.equal(wf['55'].inputs.height, 704);
  assert.equal(wf['55'].inputs.length, 121);
  assert.equal(wf['57'].inputs.fps, 24);
  assert.equal(wf['37'].inputs.unet_name, 'wan2.2_ti2v_5B_fp16.safetensors');
  assert.equal(wf['38'].inputs.clip_name, 'umt5_xxl_fp8_e4m3fn_scaled.safetensors');
  assert.equal(wf['39'].inputs.vae_name, 'wan2.2_vae.safetensors');
  const seed = wf['3'].inputs.seed;
  assert.ok(typeof seed === 'number' && Number.isInteger(seed) && seed >= 0);
  assert.equal(wf['56'], undefined);
});

test('the frame count is 4n+1 at 24 fps and portrait swaps the size', async () => {
  assert.equal(wanFrames(5), 121);
  assert.equal(wanFrames(2), 49);
  assert.equal(wanFrames(999), 241);
  handler = () => jsonRes(fixture('prompt-ok.json'));
  await localDriver.start(job(clip({ aspect: '9:16', seconds: 2 }), 'wan2.2-ti2v-5b'));
  const wf = workflowSent();
  assert.equal(wf['55'].inputs.width, 704);
  assert.equal(wf['55'].inputs.height, 1280);
  assert.equal(wf['55'].inputs.length, 49);
});

test('a reference image is uploaded and becomes the start frame', async () => {
  const image = path.join(dir, 'ref.png');
  fs.writeFileSync(image, Buffer.from([137, 80, 78, 71]));
  handler = url =>
    url.pathname === '/upload/image'
      ? jsonRes('{"name":"ref.png","subfolder":"","type":"input"}')
      : jsonRes(fixture('prompt-ok.json'));
  await localDriver.start(job(clip({ image }), 'wan2.2-ti2v-5b'));
  assert.ok(sent.some(s => s.url === `${COMFY}/upload/image` && s.method === 'POST'));
  const wf = workflowSent();
  assert.deepEqual(wf['56'], { class_type: 'LoadImage', inputs: { image: 'ref.png' } });
  assert.deepEqual(wf['55'].inputs.start_image, ['56', 0]);
});

test('a still posts the FLUX.2 klein workflow with size and prompt', async () => {
  handler = () => jsonRes(fixture('prompt-ok.json'));
  await localDriver.start(job(still, 'flux.2-klein-4b'));
  const wf = workflowSent();
  assert.equal(wf['4'].inputs.text, 'a lighthouse at dusk');
  assert.equal(wf['6'].inputs.width, 864);
  assert.equal(wf['6'].inputs.height, 1536);
  assert.equal(wf['7'].inputs.steps, 4);
  assert.equal(wf['10'].inputs.cfg, 1);
  assert.equal(wf['1'].inputs.unet_name, 'flux-2-klein-4b-fp8.safetensors');
  assert.equal(wf['2'].inputs.clip_name, 'qwen_3_4b.safetensors');
  assert.equal(wf['3'].inputs.vae_name, 'flux2-vae.safetensors');
});

test('an LTX clip has no workflow yet and says so', async () => {
  await assert.rejects(
    localDriver.start(job(clip(), 'ltx-2.3-22b-distilled')),
    (e: unknown) => e instanceof MediaError && e.code === 'bad_request' && /wan2\.2-ti2v-5b/.test(e.message),
  );
  assert.equal(sent.length, 0);
});

test('polling waits while queued, then fetches the video from /view', async () => {
  const state = { history: '{}', queue: fixture('queue-running.json') };
  handler = url => {
    if (url.pathname === `/history/${PID}`) return jsonRes(state.history);
    if (url.pathname === '/queue') return jsonRes(state.queue);
    if (url.pathname === '/view') return new Response(Buffer.from('MP4BYTES'));
    return new Response('', { status: 404 });
  };
  const j = job(clip(), 'wan2.2-ti2v-5b');
  assert.equal(await localDriver.poll!(j, PID), null);
  state.history = fixture('history-success-video.json');
  const out = await localDriver.poll!(j, PID);
  assert.ok(out?.status === 'done');
  assert.equal(out.mediaType, 'video/mp4');
  assert.equal(out.seconds, 5);
  assert.equal(out.costUsd, 0);
  assert.equal(fs.readFileSync(out.file, 'utf8'), 'MP4BYTES');
  const view = sent.find(s => s.url.startsWith(`${COMFY}/view`));
  assert.equal(view?.url, `${COMFY}/view?filename=clip_00001_.mp4&subfolder=friday&type=output`);
});

test('a finished still is fetched as a PNG', async () => {
  handler = url =>
    url.pathname === '/view' ? new Response(Buffer.from('PNGBYTES')) : jsonRes(fixture('history-success-image.json'));
  const out = await localDriver.poll!(job(still, 'flux.2-klein-4b'), PID);
  assert.ok(out?.status === 'done');
  assert.equal(out.mediaType, 'image/png');
  assert.equal(out.seconds, null);
  assert.ok(out.file.endsWith('local-still.png'));
});

test('an id ComfyUI has in neither history nor queue is forgotten', async () => {
  handler = url => jsonRes(url.pathname === '/queue' ? fixture('queue-empty.json') : '{}');
  await assert.rejects(localDriver.poll!(job(clip(), 'wan2.2-ti2v-5b'), PID), VendorForgotError);
});

test('a missing model file is named with the folder to put it in', async () => {
  handler = () => jsonRes(fixture('prompt-missing-model.json'), 400);
  await assert.rejects(
    localDriver.start(job(clip(), 'wan2.2-ti2v-5b')),
    (e: unknown) =>
      e instanceof MediaError &&
      e.code === 'vendor_refused' &&
      e.message.includes('wan2.2_ti2v_5B_fp16.safetensors') &&
      e.message.includes('models/diffusion_models'),
  );
});

test('running out of GPU memory is reported plainly', async () => {
  handler = () => jsonRes(fixture('history-oom.json'));
  await assert.rejects(
    localDriver.poll!(job(clip(), 'wan2.2-ti2v-5b'), PID),
    (e: unknown) => e instanceof MediaError && e.code === 'vendor_refused' && /out of GPU memory/.test(e.message),
  );
});

test('another node failure names the node and its message', async () => {
  handler = () => jsonRes(fixture('history-node-error.json'));
  await assert.rejects(
    localDriver.poll!(job(clip(), 'wan2.2-ti2v-5b'), PID),
    (e: unknown) => e instanceof MediaError && e.message === 'ComfyUI failed in VAEDecode: shape mismatch',
  );
});

test('a server that is not answering says where it looked', async () => {
  vi.stubGlobal('fetch', () => Promise.reject(new TypeError('fetch failed')));
  await assert.rejects(
    localDriver.start(job(still, 'flux.2-klein-4b')),
    (e: unknown) => e instanceof MediaError && e.code === 'no_provider' && e.message.includes(`${COMFY}`),
  );
});

test('a missing URL setting is a no_provider error naming the fix', async () => {
  setSetting('comfyui_url', '');
  await assert.rejects(
    localDriver.start(job(still, 'flux.2-klein-4b')),
    (e: unknown) => e instanceof MediaError && e.code === 'no_provider' && /Settings/.test(e.message),
  );
});

function wav(seconds: number): Buffer {
  const rate = 24_000 * 2;
  const data = Buffer.alloc(Math.round(seconds * rate));
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(rate, 28);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

test('voice posts to the OpenAI-compatible speech route and saves the WAV', async () => {
  handler = () => new Response(new Uint8Array(wav(2)));
  const call: MediaCall = { kind: 'voice', req: { text: 'Hello there.', voice: 'am_michael' } };
  const out = await localDriver.start(job(call, 'kokoro-82m'));
  assert.ok(out.status === 'done');
  assert.equal(out.mediaType, 'audio/wav');
  assert.equal(out.seconds, 2);
  assert.equal(sent[0].url, `${SPEECH}/v1/audio/speech`);
  assert.deepEqual(JSON.parse(sent[0].body ?? '{}'), {
    model: 'kokoro',
    input: 'Hello there.',
    voice: 'am_michael',
    response_format: 'wav',
  });
});

test('an unknown voice is a bad_request', async () => {
  handler = () => new Response('{"detail":"voice not found"}', { status: 404 });
  const call: MediaCall = { kind: 'voice', req: { text: 'Hi', voice: null } };
  await assert.rejects(
    localDriver.start(job(call, 'kokoro-82m')),
    (e: unknown) => e instanceof MediaError && e.code === 'bad_request' && e.message.includes('af_bella'),
  );
});

test('test() reports both servers ready when the model files are present', async () => {
  handler = url => {
    if (url.pathname === '/v1/audio/voices') return jsonRes(fixture('voices.json'));
    const cls = url.pathname.replace('/object_info/', '');
    const files: Record<string, string[]> = {
      UNETLoader: ['wan2.2_ti2v_5B_fp16.safetensors', 'flux-2-klein-4b-fp8.safetensors'],
      CLIPLoader: ['umt5_xxl_fp8_e4m3fn_scaled.safetensors', 'qwen_3_4b.safetensors'],
      VAELoader: ['wan2.2_vae.safetensors', 'flux2-vae.safetensors'],
    };
    const input = { UNETLoader: 'unet_name', CLIPLoader: 'clip_name', VAELoader: 'vae_name' }[cls] ?? 'x';
    return jsonRes(JSON.stringify({ [cls]: { input: { required: { [input]: [files[cls] ?? [], {}] } } } }));
  };
  const r = await localDriver.test();
  assert.equal(r.ok, true, r.message);
  assert.match(r.message, /clips \(Wan 2\.2 5B\) is ready/);
  assert.match(r.message, /with 3 voices/);
});

test('test() names the model files ComfyUI lacks', async () => {
  setSetting('local_speech_url', '');
  handler = url => {
    const cls = url.pathname.replace('/object_info/', '');
    if (cls === 'UNETLoader') return jsonRes(fixture('object-info-unet.json'));
    return jsonRes(JSON.stringify({ [cls]: { input: { required: { clip_name: [[], {}], vae_name: [[], {}] } } } }));
  };
  const r = await localDriver.test();
  assert.equal(r.ok, false);
  assert.match(r.message, /flux-2-klein-4b-fp8\.safetensors \(into models\/diffusion_models\)/);
  assert.match(r.message, /wan2\.2_vae\.safetensors \(into models\/vae\)/);
  assert.doesNotMatch(r.message, /wan2\.2_ti2v_5B_fp16/);
});

test('test() says so when a server does not answer', async () => {
  vi.stubGlobal('fetch', () => Promise.reject(new TypeError('fetch failed')));
  const r = await localDriver.test();
  assert.equal(r.ok, false);
  assert.match(r.message, /ComfyUI is not answering/);
  assert.match(r.message, /speech server is not answering/i);
  // Each server's sentence ends with a full stop so the two read as two sentences.
  assert.match(r.message, /\(fetch failed\)\. The speech server/);
});
