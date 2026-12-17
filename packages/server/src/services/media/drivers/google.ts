import fs from 'node:fs';
import path from 'node:path';
import type { ClipRequest, MediaModel } from '@friday/shared';
import { getSetting } from '../../../db.js';
import { log } from '../../../log.js';
import { errorMessage, redactSecrets } from '../../../util.js';
import { MediaError, VendorForgotError, type DriverJob, type DriverOutcome, type MediaDriver } from '../types.js';

// The Google driver (docs/video-plan.md, Sub-project 4, step 16), built from the
// Gemini API documentation read on 2026-09-30 with no live call:
//   Veo 3.1   https://ai.google.dev/gemini-api/docs/veo  (predictLongRunning, poll the operation, download the uri)
//   Images    https://ai.google.dev/gemini-api/docs/image-generation  (Interactions API)
//   Speech    https://ai.google.dev/gemini-api/docs/speech-generation  (Interactions API)
//   Lyria     https://ai.google.dev/gemini-api/docs/music-generation  (Interactions API)
// The key goes in the x-goog-api-key header only, never the URL, and every
// message that leaves this module is scrubbed of it.

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const SYNC_TIMEOUT_MS = 5 * 60_000;
const SHORT_TIMEOUT_MS = 30_000;
const DEFAULT_VOICE = 'Kore';
const VEO_DURATIONS = [4, 6, 8];
const WAV_BYTES_PER_SECOND = 48_000; // 24 kHz, 16-bit, mono
const WAV_HEADER = 44;

const SEEN = '2026-09-30';
function row(
  capability: MediaModel['capability'],
  model: string,
  resolution: string | null,
  unit: MediaModel['unit'],
  price_usd: number,
  label: string,
  confirmed: boolean,
): MediaModel {
  return { provider: 'google', capability, model, resolution, unit, price_usd, label, seen: SEEN, confirmed };
}

// Registry rows for the session to register in place of the placeholder Google
// rows. Prices are Google's pricing page as read on 2026-09-30. Speech is billed
// per audio token, so its per-kchar figure is an estimate (about 25 tokens a
// second, about 15 characters a second) and stays unconfirmed. The first row of
// a Veo model is 720p, the API's own default.
export const GOOGLE_MODELS: readonly MediaModel[] = [
  row('clip', 'veo-3.1-generate-preview', '720p', 'second', 0.4, 'Veo 3.1', true),
  row('clip', 'veo-3.1-generate-preview', '1080p', 'second', 0.4, 'Veo 3.1', true),
  row('clip', 'veo-3.1-generate-preview', '4k', 'second', 0.6, 'Veo 3.1', true),
  row('clip', 'veo-3.1-fast-generate-preview', '720p', 'second', 0.1, 'Veo 3.1 Fast', true),
  row('clip', 'veo-3.1-fast-generate-preview', '1080p', 'second', 0.12, 'Veo 3.1 Fast', true),
  row('clip', 'veo-3.1-fast-generate-preview', '4k', 'second', 0.3, 'Veo 3.1 Fast', true),
  row('clip', 'veo-3.1-lite-generate-preview', '720p', 'second', 0.05, 'Veo 3.1 Lite', true),
  row('clip', 'veo-3.1-lite-generate-preview', '1080p', 'second', 0.08, 'Veo 3.1 Lite', true),
  row('still', 'gemini-3.1-flash-image', null, 'image', 0.067, 'Gemini 3.1 Flash Image (1K)', true),
  row('still', 'gemini-3.1-flash-lite-image', null, 'image', 0.0336, 'Gemini 3.1 Flash Lite Image (1K)', true),
  row('still', 'gemini-3-pro-image', null, 'image', 0.134, 'Gemini 3 Pro Image (1K)', true),
  row('voice', 'gemini-3.8-flash-tts', null, 'kchar', 0.015, 'Gemini 3.8 Flash TTS (estimate)', false),
  row('voice', 'gemini-3.8-flash-lite-tts', null, 'kchar', 0.01, 'Gemini 3.8 Flash-Lite TTS (estimate)', false),
  row('music', 'lyria-3.5', null, 'song', 0.08, 'Lyria 3.5 (full song)', true),
  row('music', 'lyria-3-clip-preview', null, 'clip', 0.04, 'Lyria 3 clip (fixed 30 s)', true),
  row('music', 'lyria-3-pro-preview', null, 'song', 0.08, 'Lyria 3 Pro (full song)', false),
];

type Json = Record<string, unknown>;

function rec(v: unknown): Json | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
}
function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

function key(): string {
  const k = getSetting('gemini_api_key');
  if (!k) throw new MediaError('no_provider', 'Google is not connected: add its key in Settings, Integrations.');
  return k;
}

function scrub(text: string): string {
  let out = redactSecrets(text);
  const k = getSetting('gemini_api_key');
  if (k && k.length >= 6) out = out.split(k).join('[redacted]');
  return out.slice(0, 500);
}

// Google's error body is { error: { code, message, status } }.
function failure(httpStatus: number, body: unknown, what: string): MediaError {
  const err = rec(rec(body)?.error);
  const message = scrub(str(err?.message) ?? `HTTP ${httpStatus}`);
  const status = str(err?.status) ?? '';
  const text = `Google ${what} failed (${httpStatus}${status ? ' ' + status : ''}): ${message}`;
  if (/api key not valid|api_key_invalid|invalid api key/i.test(message)) return new MediaError('unauthorized', text);
  if (httpStatus === 401 || httpStatus === 403) return new MediaError('unauthorized', text);
  if (httpStatus === 429) return new MediaError('over_budget', `Google quota or rate limit reached. ${text}`);
  if (httpStatus === 408 || httpStatus >= 500) return new MediaError('vendor_timeout', text);
  if (/safety|blocked|prohibited|policy|responsible ai|filtered/i.test(message)) {
    return new MediaError('vendor_refused', text);
  }
  return new MediaError('bad_request', text);
}

async function send(url: string, init: RequestInit, timeoutMs: number, what: string): Promise<Response> {
  const headers = { 'x-goog-api-key': key(), ...(init.headers as Record<string, string> | undefined) };
  try {
    return await fetch(url, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    log.warn(`google ${what}: request did not complete`);
    throw new MediaError('vendor_timeout', `Google could not be reached for ${what}: ${scrub(errorMessage(err))}`);
  }
}

async function readJson(res: Response, what: string): Promise<Json> {
  const text = await res.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // a non-JSON error page; handled below
  }
  if (!res.ok) throw failure(res.status, body, what);
  const out = rec(body);
  if (!out) throw new MediaError('vendor_timeout', `Google answered ${what} with something that is not JSON.`);
  return out;
}

async function postJson(url: string, body: unknown, timeoutMs: number, what: string): Promise<Json> {
  const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  return readJson(await send(url, init, timeoutMs, what), what);
}

function save(job: DriverJob, base: string, ext: string, bytes: Buffer): string {
  fs.mkdirSync(job.dir, { recursive: true });
  const file = path.join(job.dir, `${base}${ext}`);
  fs.writeFileSync(file, bytes);
  return file;
}

// ---------- clips: Veo 3.1 ----------

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

// Veo 3.1 takes 4, 6, or 8 s (a longer ask is capped at 8, the composition covers the rest), and only 8 at 1080p, 4k, and with a reference image.
function veoParams(req: ClipRequest & { resolution: string | null; image: string | null }) {
  if (req.aspect !== '16:9' && req.aspect !== '9:16') {
    throw new MediaError('bad_request', `Veo makes 16:9 or 9:16 clips, not ${req.aspect}.`);
  }
  const resolution = (req.resolution ?? '720p').toLowerCase();
  const forced8 = resolution !== '720p' || !!req.image;
  const seconds = forced8 ? 8 : (VEO_DURATIONS.find(d => d >= req.seconds) ?? 8); // never shorter than asked, up to 8 s
  return { aspectRatio: req.aspect, resolution, seconds };
}

async function startClip(job: DriverJob): Promise<DriverOutcome> {
  if (job.call.kind !== 'clip') throw new MediaError('bad_request', 'Not a clip call.');
  const { req } = job.call;
  const p = veoParams(req);
  const instance: Json = { prompt: req.prompt };
  if (req.image) {
    const mimeType = IMAGE_MIME[path.extname(req.image).toLowerCase()];
    if (!mimeType) throw new MediaError('bad_request', 'The reference image must be a PNG, JPEG, or WebP file.');
    instance.image = { inlineData: { mimeType, data: fs.readFileSync(req.image).toString('base64') } };
  }
  const body = {
    instances: [instance],
    parameters: { aspectRatio: p.aspectRatio, resolution: p.resolution, durationSeconds: String(p.seconds) },
  };
  const op = await postJson(`${BASE}/models/${job.model}:predictLongRunning`, body, SHORT_TIMEOUT_MS, 'clip start');
  const name = str(op.name);
  if (!name) throw new MediaError('vendor_refused', 'Google accepted the clip but returned no operation name.');
  return { status: 'running', vendorJobId: name };
}

async function pollClip(job: DriverJob, name: string): Promise<DriverOutcome | null> {
  const res = await send(`${BASE}/${name}`, { method: 'GET' }, SHORT_TIMEOUT_MS, 'clip poll');
  if (res.status === 404) throw new VendorForgotError(`Google no longer knows operation ${name}`);
  const op = await readJson(res, 'clip poll');
  if (op.done !== true) return null;
  const opError = rec(op.error);
  if (opError) throw failure(typeof opError.code === 'number' && opError.code >= 400 ? opError.code : 400, op, 'clip');
  const out = rec(rec(op.response)?.generateVideoResponse);
  const samples = Array.isArray(out?.generatedSamples) ? (out.generatedSamples as unknown[]) : [];
  const uri = str(rec(rec(samples[0])?.video)?.uri);
  if (!uri) {
    const reasons = Array.isArray(out?.raiMediaFilteredReasons) ? out.raiMediaFilteredReasons.map(String) : [];
    throw new MediaError(
      'vendor_refused',
      `Google filtered this clip: ${scrub(reasons.join(' ') || 'no reason given')}`,
    );
  }
  const download = await send(uri, { method: 'GET', redirect: 'follow' }, SYNC_TIMEOUT_MS, 'clip download');
  if (!download.ok) throw failure(download.status, null, 'clip download');
  const file = save(job, 'google-clip', '.mp4', Buffer.from(await download.arrayBuffer()));
  const seconds = job.call.kind === 'clip' ? veoParams(job.call.req).seconds : null;
  return { status: 'done', file, mediaType: 'video/mp4', seconds };
}

// ---------- stills, speech, music: the Interactions API ----------

// The first block of the wanted type carrying base64 data. Searched anywhere in
// the answer because the docs show the block under steps[].content[] on some
// pages and under an output field on others.
function findMedia(node: unknown, type: 'image' | 'audio', depth = 0): { data: string; mime: string | null } | null {
  if (depth > 6 || !node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findMedia(item, type, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const o = node as Json;
  const data = str(o.data);
  if (o.type === type && data) return { data, mime: str(o.mime_type) ?? str(o.mimeType) };
  for (const v of Object.values(o)) {
    const hit = findMedia(v, type, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function refusal(body: Json, what: string): MediaError {
  const block = str(rec(body.promptFeedback)?.blockReason);
  const status = str(body.status);
  const why = block ? `blocked (${block})` : status ? `ended ${status}` : 'returned no file';
  return new MediaError('vendor_refused', `Google ${what} ${why}.`);
}

function extFor(mime: string | null, fallback: string): string {
  const m = (mime ?? '').toLowerCase();
  if (m.includes('png')) return '.png';
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
  if (m.includes('webp')) return '.webp';
  if (m.includes('mpeg') || m.includes('mp3')) return '.mp3';
  if (m.includes('wav')) return '.wav';
  if (m.includes('opus')) return '.opus';
  return fallback;
}

interface Interaction {
  body: Json;
  type: 'image' | 'audio';
  base: string;
  fallback: string;
}

function interactionFor(job: DriverJob): Interaction {
  const call = job.call;
  switch (call.kind) {
    case 'still':
      return {
        type: 'image',
        base: 'google-still',
        fallback: '.png',
        body: {
          model: job.model,
          input: [{ type: 'text', text: call.req.prompt }],
          // 1K is the one size every image model takes, and the size the registry prices.
          response_format: { type: 'image', mime_type: 'image/png', aspect_ratio: call.req.aspect, image_size: '1K' },
        },
      };
    case 'voice':
      return {
        type: 'audio',
        base: 'google-voice',
        fallback: '.wav',
        body: {
          model: job.model,
          input: [{ type: 'user_input', content: [{ type: 'text', text: call.req.text }] }],
          response_format: { type: 'audio', mime_type: 'audio/wav', sample_rate: 24000 },
          generation_config: { speech_config: [{ voice: call.req.voice ?? DEFAULT_VOICE }] },
        },
      };
    case 'music': {
      if (call.req.sound_effect) throw new MediaError('bad_request', 'Google makes no sound effects.');
      // Lyria has no duration parameter: the length is asked for in the prompt,
      // and the clip model is a fixed 30 s whatever is asked.
      const fixed = job.model === 'lyria-3-clip-preview';
      const length = fixed ? '' : ` Make it about ${Math.round(call.req.seconds)} seconds long.`;
      return {
        type: 'audio',
        base: 'google-music',
        fallback: '.mp3',
        body: { model: job.model, input: `${call.req.prompt}${length}` },
      };
    }
    case 'clip':
      throw new MediaError('bad_request', 'Clips do not go through the Interactions API.');
  }
}

async function interact(job: DriverJob): Promise<DriverOutcome> {
  const { body, type, base, fallback } = interactionFor(job);
  const answer = await postJson(`${BASE}/interactions`, body, SYNC_TIMEOUT_MS, job.call.kind);
  const media = findMedia(answer, type);
  if (!media) throw refusal(answer, job.call.kind);
  const bytes = Buffer.from(media.data, 'base64');
  const ext = extFor(media.mime, fallback);
  const isWav = ext === '.wav' && bytes.length > WAV_HEADER;
  const seconds = isWav ? Math.round(((bytes.length - WAV_HEADER) / WAV_BYTES_PER_SECOND) * 10) / 10 : null;
  const mediaType = media.mime ?? (type === 'image' ? 'image/png' : 'audio/mpeg');
  return { status: 'done', file: save(job, base, ext, bytes), mediaType, seconds };
}

export const googleDriver: MediaDriver = {
  id: 'google',
  capabilities: ['clip', 'still', 'voice', 'music'],
  connected: () => !!getSetting('gemini_api_key'),
  start: job => (job.call.kind === 'clip' ? startClip(job) : interact(job)),
  poll: (job, vendorJobId) => pollClip(job, vendorJobId),
  // The Settings button: the cheapest authenticated call, listing one model.
  async test() {
    try {
      const res = await send(`${BASE}/models?pageSize=1`, { method: 'GET' }, SHORT_TIMEOUT_MS, 'key test');
      if (res.ok) return { ok: true, message: 'Google accepted the key.' };
      const body: unknown = await res.json().catch(() => null);
      const err = failure(res.status, body, 'key test');
      return { ok: false, message: err.code === 'unauthorized' ? 'Google rejected the key.' : err.message };
    } catch (err) {
      return { ok: false, message: err instanceof MediaError ? err.message : scrub(errorMessage(err)) };
    }
  },
};
