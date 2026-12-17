import fs from 'node:fs';
import path from 'node:path';
import type { MediaModel } from '@friday/shared';
import { getSetting } from '../../../db.js';
import { log } from '../../../log.js';
import { MediaError, type DriverJob, type DriverOutcome, type MediaDriver } from '../types.js';

// The ElevenLabs driver: speech, music, and sound effects (docs/video-plan.md,
// Sub-project 4). Built from the vendor's documentation, with no live call:
//   speech        POST /v1/text-to-speech/{voice_id}   https://elevenlabs.io/docs/api-reference/text-to-speech/convert
//   music         POST /v1/music                       https://elevenlabs.io/docs/api-reference/music/compose
//   sound effects POST /v1/sound-generation            https://elevenlabs.io/docs/api-reference/text-to-sound-effects/convert
//   voices        GET  /v2/voices                      https://elevenlabs.io/docs/api-reference/voices/search
//   user          GET  /v1/user                        https://elevenlabs.io/docs/api-reference/user/get
//   model ids     https://elevenlabs.io/docs/overview/models
// Every call is synchronous: the response body is the audio, so there is no
// poll(). The key is read from the instance settings per call and sent only in
// the xi-api-key header.

const BASE = 'https://api.elevenlabs.io';
const KEY_SETTING = 'elevenlabs_api_key';
const TIMEOUT_MS = 180_000;
const TEST_TIMEOUT_MS = 15_000;

// The one output format used everywhere: 44.1 kHz, 128 kbit/s constant-rate MP3,
// which is also how a file's length is worked out without decoding it.
const OUTPUT_FORMAT = 'mp3_44100_128';
const BYTES_PER_SECOND = 128_000 / 8;

// music_length_ms is 3000 to 600000; a sound effect is 0.5 to 30 seconds.
const MUSIC_MIN_MS = 3_000;
const MUSIC_MAX_MS = 600_000;
const SFX_MIN_S = 0.5;
const SFX_MAX_S = 30;
export const SFX_MODEL_ID = 'eleven_text_to_sound_v2';

const SEEN = '2026-09-30';

function row(
  capability: MediaModel['capability'],
  model: string,
  unit: MediaModel['unit'],
  price_usd: number,
  label: string,
  sound_effect = false,
): MediaModel {
  // Ids are confirmed against elevenlabs.io/docs; prices are the plan's
  // 2026-09-30 figures, which the documentation does not carry, so every row
  // stays confirmed: false. v4 prices are list prices (the promotional
  // 0.022 and 0.011 per 1k characters end 2026-10-12).
  return {
    provider: 'elevenlabs',
    capability,
    model,
    resolution: null,
    unit,
    price_usd,
    label,
    seen: SEEN,
    confirmed: false,
    ...(sound_effect ? { sound_effect: true } : {}),
  };
}

export const ELEVENLABS_REGISTRY_ROWS: readonly MediaModel[] = [
  row('voice', 'eleven_v4', 'kchar', 0.08, 'Eleven v4'),
  row('voice', 'eleven_v4_turbo', 'kchar', 0.04, 'Eleven v4 Turbo'),
  row('voice', 'eleven_v3', 'kchar', 0.08, 'Eleven v3'),
  row('voice', 'eleven_multilingual_v2', 'kchar', 0.04, 'Eleven Multilingual v2'),
  row('voice', 'eleven_flash_v2_5', 'kchar', 0.04, 'Eleven Flash v2.5'),
  row('voice', 'eleven_flash_v2', 'kchar', 0.04, 'Eleven Flash v2'),
  row('music', 'music_v1', 'minute', 0.15, 'Eleven Music v1'),
  row('music', 'music_v2', 'minute', 0.15, 'Eleven Music v2'),
  row('music', 'music_v2_5', 'minute', 0.15, 'Eleven Music v2.5'),
  row('music', SFX_MODEL_ID, 'minute', 0.12, 'Sound effects (up to 30 s)', true),
];

function apiKey(): string {
  const key = getSetting(KEY_SETTING)?.trim();
  if (!key) throw new MediaError('unauthorized', 'ElevenLabs has no key: add it in Settings, Integrations.');
  return key;
}

// A vendor message can echo a request; the key never appears in what we raise.
function scrub(text: string, key: string): string {
  return (key.length >= 6 ? text.split(key).join('[redacted]') : text).slice(0, 400);
}

interface VendorProblem {
  status: string | null;
  message: string;
}

// ElevenLabs answers errors as {"detail": {"status", "message"}} or, for a
// validation failure, {"detail": [{"loc", "msg", "type"}]}.
function problem(body: string): VendorProblem {
  try {
    const detail = (JSON.parse(body) as { detail?: unknown }).detail;
    if (Array.isArray(detail)) {
      const msgs = detail.map(d =>
        d && typeof d === 'object'
          ? typeof (d as { msg?: unknown }).msg === 'string'
            ? (d as { msg: string }).msg
            : ''
          : '',
      );
      return { status: null, message: msgs.filter(Boolean).join('; ') };
    }
    if (detail && typeof detail === 'object') {
      const d = detail as { status?: unknown; message?: unknown };
      return {
        status: typeof d.status === 'string' ? d.status : null,
        message: typeof d.message === 'string' ? d.message : '',
      };
    }
    if (typeof detail === 'string') return { status: null, message: detail };
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return { status: null, message: body };
}

const POLICY = /content|policy|violat|unusual_activity|blocked/i;

export function mapFailure(httpStatus: number, body: string, key: string): MediaError {
  const p = problem(body);
  const text = scrub(p.message || `HTTP ${httpStatus}`, key);
  const status = p.status ?? '';
  if (POLICY.test(status)) return new MediaError('vendor_refused', `ElevenLabs refused the request: ${text}`);
  if (status === 'quota_exceeded' || httpStatus === 402) {
    return new MediaError('vendor_refused', `ElevenLabs account quota reached: ${text}`);
  }
  if (httpStatus === 401 || status === 'invalid_api_key') {
    return new MediaError('unauthorized', 'ElevenLabs rejected the API key: check it in Settings, Integrations.');
  }
  if (httpStatus === 429 || httpStatus === 408 || httpStatus === 504 || httpStatus >= 500) {
    return new MediaError('vendor_timeout', `ElevenLabs is busy or unavailable (${httpStatus}): ${text}`);
  }
  if (httpStatus === 403) return new MediaError('unauthorized', `ElevenLabs denied access: ${text}`);
  return new MediaError('bad_request', `ElevenLabs rejected the request (${httpStatus}): ${text}`);
}

async function call(
  key: string,
  method: 'GET' | 'POST',
  pathAndQuery: string,
  body?: unknown,
  timeoutMs = TIMEOUT_MS,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${pathAndQuery}`, {
      method,
      headers: { 'xi-api-key': key, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    const why = name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : 'could not be reached';
    log.warn(`ElevenLabs ${method} ${pathAndQuery.split('?')[0]} ${why}`);
    throw new MediaError('vendor_timeout', `ElevenLabs ${why}.`);
  }
  if (!res.ok) {
    const failure = mapFailure(res.status, await res.text().catch(() => ''), key);
    log.warn(`ElevenLabs ${method} ${pathAndQuery.split('?')[0]} failed: ${failure.code}`);
    throw failure;
  }
  return res;
}

async function firstVoice(key: string): Promise<string> {
  const res = await call(key, 'GET', '/v2/voices?page_size=1');
  const data = (await res.json()) as { voices?: { voice_id?: string }[] };
  const id = data.voices?.[0]?.voice_id;
  if (!id) throw new MediaError('bad_request', 'ElevenLabs has no voice to speak with: pass --voice.');
  return id;
}

function save(job: DriverJob, name: string, bytes: Buffer): DriverOutcome {
  if (!bytes.length) throw new MediaError('vendor_refused', 'ElevenLabs returned an empty audio file.');
  fs.mkdirSync(job.dir, { recursive: true });
  const file = path.join(job.dir, name);
  fs.writeFileSync(file, bytes);
  const seconds = Math.round((bytes.length / BYTES_PER_SECOND) * 10) / 10;
  return { status: 'done', file, mediaType: 'audio/mpeg', seconds };
}

async function audio(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer());
}

async function start(job: DriverJob): Promise<DriverOutcome> {
  const key = apiKey();
  const { call: c } = job;
  const q = `output_format=${OUTPUT_FORMAT}`;
  switch (c.kind) {
    case 'voice': {
      const voice = c.req.voice ?? (await firstVoice(key));
      const res = await call(key, 'POST', `/v1/text-to-speech/${encodeURIComponent(voice)}?${q}`, {
        text: c.req.text,
        model_id: job.model,
      });
      return save(job, `elevenlabs-voice-${job.jobId}.mp3`, await audio(res));
    }
    case 'music': {
      if (c.req.sound_effect) {
        const seconds = Math.min(SFX_MAX_S, Math.max(SFX_MIN_S, c.req.seconds));
        const res = await call(key, 'POST', `/v1/sound-generation?${q}`, {
          text: c.req.prompt,
          duration_seconds: seconds,
          model_id: SFX_MODEL_ID,
        });
        return save(job, `elevenlabs-sfx-${job.jobId}.mp3`, await audio(res));
      }
      const ms = Math.min(MUSIC_MAX_MS, Math.max(MUSIC_MIN_MS, Math.round(c.req.seconds * 1000)));
      const res = await call(key, 'POST', `/v1/music?${q}`, {
        prompt: c.req.prompt,
        music_length_ms: ms,
        model_id: job.model,
      });
      return save(job, `elevenlabs-music-${job.jobId}.mp3`, await audio(res));
    }
    default:
      throw new MediaError('no_provider', `ElevenLabs cannot make a ${c.kind}.`);
  }
}

// One authenticated read that spends no credits: GET /v1/user. A 401 is a bad
// key; anything else that fails is the network or the vendor.
async function test(): Promise<{ ok: boolean; message: string }> {
  let key: string;
  try {
    key = apiKey();
  } catch {
    return { ok: false, message: 'No ElevenLabs key is saved yet.' };
  }
  try {
    const res = await call(key, 'GET', '/v1/user', undefined, TEST_TIMEOUT_MS);
    const data = (await res.json()) as { subscription?: { character_count?: number; character_limit?: number } };
    const sub = data.subscription;
    const usage =
      sub && typeof sub.character_count === 'number' && typeof sub.character_limit === 'number'
        ? ` ${sub.character_count} of ${sub.character_limit} characters used this period.`
        : '';
    return { ok: true, message: `ElevenLabs accepted the key.${usage}` };
  } catch (err) {
    if (err instanceof MediaError) {
      return {
        ok: false,
        message:
          err.code === 'unauthorized'
            ? 'ElevenLabs rejected the key.'
            : `Could not reach ElevenLabs to check the key: ${err.message}`,
      };
    }
    return { ok: false, message: 'Could not check the ElevenLabs key.' };
  }
}

export const elevenLabsDriver: MediaDriver = {
  id: 'elevenlabs',
  capabilities: ['voice', 'music'],
  connected: () => !!getSetting(KEY_SETTING)?.trim(),
  start,
  test,
};
