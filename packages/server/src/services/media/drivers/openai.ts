import fs from 'node:fs';
import path from 'node:path';
import type { MediaAspect, MediaModel } from '@friday/shared';
import { getSetting } from '../../../db.js';
import { log } from '../../../log.js';
import { MediaError, type DriverJob, type DriverOutcome, type DriverTestResult, type MediaDriver } from '../types.js';

// The OpenAI media driver: stills and speech only. Sora's API was removed on
// 2026-09-24, so a clip or music request answers the seam's `no_provider`.
// Built from OpenAI's documentation with no live call (owner decision,
// 2026-09-30); every shape below cites the page it comes from:
//   images    https://developers.openai.com/api/docs/guides/image-generation
//   speech    https://developers.openai.com/api/docs/guides/text-to-speech
//   models    https://developers.openai.com/api/docs/models/gpt-4o-mini-tts
//   errors    https://developers.openai.com/api/docs/guides/error-codes
//   pricing   https://developers.openai.com/api/docs/pricing

const BASE = 'https://api.openai.com/v1';
const TIMEOUT_MS = 180_000;
const TEST_TIMEOUT_MS = 20_000;
const DEFAULT_VOICE = 'marin';

// Recommended sizes only (the guide also allows custom multiples of 16, but
// the composition crops a still, so the nearest recommended shape is enough).
const SIZE: Record<MediaAspect, string> = { '16:9': '1536x1024', '9:16': '1024x1536', '1:1': '1024x1024' };

// Image models have no published per-image price: the pricing page bills
// tokens (image output $30 per 1M for both models) and says to use a
// calculator that cannot estimate them. The prices below are estimates for a
// medium 1024 image and for speech (audio output $12 per 1M tokens), so every
// row stays `confirmed: false`. The model ids themselves are confirmed on the
// image-generation guide and the model pages.
const SEEN = '2026-09-30';
function row(
  capability: 'still' | 'voice',
  model: string,
  unit: 'image' | 'kchar',
  price: number,
  label: string,
): MediaModel {
  return {
    provider: 'openai',
    capability,
    model,
    resolution: null,
    unit,
    price_usd: price,
    label,
    seen: SEEN,
    confirmed: false,
  };
}

export const OPENAI_REGISTRY: readonly MediaModel[] = [
  row('still', 'gpt-image-2.5-flare', 'image', 0.04, 'GPT-Image-2.5 Flare (fast)'),
  row('still', 'gpt-image-2.5-sunburst', 'image', 0.04, 'GPT-Image-2.5 Sunburst (most capable)'),
  row('voice', 'gpt-4o-mini-tts', 'kchar', 0.0167, 'GPT-4o mini TTS'),
];

function apiKey(): string {
  return getSetting('openai_api_key')?.trim() ?? '';
}

// A vendor message can quote the key back ("Incorrect API key provided: ...").
function scrub(text: string, key: string): string {
  let out = key.length >= 6 ? text.split(key).join('[redacted]') : text;
  out = out.replace(/sk-[A-Za-z0-9_-]{6,}/g, '[redacted]');
  return out.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
}

interface ErrorBody {
  error?: { message?: unknown; code?: unknown; type?: unknown };
}

async function vendorError(res: Response, key: string): Promise<MediaError> {
  let body: ErrorBody = {};
  try {
    body = (await res.json()) as ErrorBody;
  } catch {
    // A body that is not JSON: the status alone decides.
  }
  const code = typeof body.error?.code === 'string' ? body.error.code : '';
  const type = typeof body.error?.type === 'string' ? body.error.type : '';
  const said = typeof body.error?.message === 'string' ? body.error.message : `HTTP ${res.status}`;
  const message = scrub(`OpenAI: ${said}`, key);
  log.warn('openai media request failed', { status: res.status, code, type });
  const refused =
    code === 'moderation_blocked' || code === 'content_policy_violation' || type === 'image_generation_user_error';
  if (res.status === 401 || res.status === 403) return new MediaError('unauthorized', message);
  if (refused) return new MediaError('vendor_refused', message);
  if (res.status === 429) {
    const money = /quota|credit|spend_limit|usage_limit/.test(`${code} ${type}`);
    return new MediaError(money ? 'over_budget' : 'vendor_timeout', message);
  }
  if (res.status >= 500) return new MediaError('vendor_timeout', message);
  return new MediaError('bad_request', message);
}

async function call(url: string, init: RequestInit, key: string, timeoutMs = TIMEOUT_MS): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const why = err instanceof Error ? err.name : 'error';
    log.warn('openai media request did not complete', { why });
    throw new MediaError('vendor_timeout', `OpenAI could not be reached (${why}).`);
  }
  if (!res.ok) throw await vendorError(res, key);
  return res;
}

function headers(key: string): Record<string, string> {
  return { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
}

function save(job: DriverJob, name: string, bytes: Buffer): string {
  fs.mkdirSync(job.dir, { recursive: true });
  const file = path.join(job.dir, name);
  fs.writeFileSync(file, bytes);
  return file;
}

async function still(job: DriverJob, key: string): Promise<DriverOutcome> {
  if (job.call.kind !== 'still') throw new MediaError('bad_request', 'Not a still.');
  const { prompt, aspect } = job.call.req;
  const res = await call(
    `${BASE}/images/generations`,
    {
      method: 'POST',
      headers: headers(key),
      body: JSON.stringify({ model: job.model, prompt, size: SIZE[aspect], n: 1, output_format: 'png' }),
    },
    key,
  );
  const body = (await res.json()) as { data?: { b64_json?: unknown }[] };
  const b64 = body.data?.[0]?.b64_json;
  if (typeof b64 !== 'string' || !b64) throw new MediaError('vendor_refused', 'OpenAI returned no image.');
  const file = save(job, 'openai-still.png', Buffer.from(b64, 'base64'));
  return { status: 'done', file, mediaType: 'image/png', seconds: null };
}

// WAV keeps the length exact: the fmt chunk's byte rate and the bytes that
// arrived give the seconds, which an MP3 would only estimate.
export function wavSeconds(bytes: Buffer): number | null {
  if (bytes.length < 44 || bytes.toString('latin1', 0, 4) !== 'RIFF') return null;
  const byteRate = bytes.readUInt32LE(28);
  if (!byteRate) return null;
  return Math.round(((bytes.length - 44) / byteRate) * 10) / 10;
}

async function voice(job: DriverJob, key: string): Promise<DriverOutcome> {
  if (job.call.kind !== 'voice') throw new MediaError('bad_request', 'Not a voice.');
  const { text, voice: voiceId } = job.call.req;
  const res = await call(
    `${BASE}/audio/speech`,
    {
      method: 'POST',
      headers: headers(key),
      body: JSON.stringify({
        model: job.model,
        input: text,
        voice: voiceId?.trim() || DEFAULT_VOICE,
        response_format: 'wav',
      }),
    },
    key,
  );
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length) throw new MediaError('vendor_refused', 'OpenAI returned no audio.');
  const file = save(job, 'openai-voice.wav', bytes);
  return { status: 'done', file, mediaType: 'audio/wav', seconds: wavSeconds(bytes) };
}

export const openaiDriver: MediaDriver = {
  id: 'openai',
  capabilities: ['still', 'voice'],
  connected: () => apiKey() !== '',
  async start(job) {
    const key = apiKey();
    if (!key) throw new MediaError('unauthorized', 'OpenAI has no key: add it in Settings, Integrations.');
    switch (job.call.kind) {
      case 'still':
        return still(job, key);
      case 'voice':
        return voice(job, key);
      default:
        throw new MediaError('no_provider', `OpenAI cannot make a ${job.call.kind}: it makes stills and speech only.`);
    }
  },
  // Listing models is free and needs the key, so it tells a bad key from a
  // network failure without spending anything.
  async test(): Promise<DriverTestResult> {
    const key = apiKey();
    if (!key) return { ok: false, message: 'No OpenAI key is set.' };
    try {
      await call(`${BASE}/models`, { method: 'GET', headers: headers(key) }, key, TEST_TIMEOUT_MS);
      return { ok: true, message: 'OpenAI accepted the key.' };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? scrub(err.message, key) : 'OpenAI could not be tested.' };
    }
  },
};
