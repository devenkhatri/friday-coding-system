import fs from 'node:fs';
import path from 'node:path';
import type { MediaAspect, MediaModel } from '@friday/shared';
import { getSetting } from '../../../db.js';
import { log } from '../../../log.js';
import { errorMessage, redactSecrets } from '../../../util.js';
import {
  MediaError,
  VendorForgotError,
  type DriverJob,
  type DriverOutcome,
  type DriverTestResult,
  type MediaCall,
  type MediaDriver,
} from '../types.js';

// The Runway driver: clips (docs/video-plan.md, Sub-project 4). Built from the
// vendor's documentation with no live call; every fact below is from
// https://docs.dev.runwayml.com (read 2026-09-30):
//   base URL, auth, version   /ai-context.md - https://api.dev.runwayml.com, `Authorization: Bearer <secret>`,
//                             `X-Runway-Version: 2024-11-06` required on every request
//   text to video             /api.md, POST /v1/text_to_video - model `gen4.5` only of the two we use
//   image to video            /api.md, POST /v1/image_to_video - `gen4.5` and `gen4_turbo`
//   task polling              /api.md, GET /v1/tasks/{id} - PENDING, THROTTLED, RUNNING, SUCCEEDED, FAILED, CANCELLED
//   inputs (data URIs)        /assets/inputs.md - JPEG, PNG, WebP; 5MB limit on the encoded URI
//   HTTP errors               /errors/errors.md
//   task failure codes        /errors/task-failures.md
//   organization              /api.md, GET /v1/organization - creditBalance, the Settings test call
//   prices                    /guides/pricing.md - $0.01 per credit; gen4.5 12, gen4_turbo 5 credits per second
// The key is read from the instance settings per call and sent only in the
// Authorization header of calls to the Runway API; the output download is a
// presigned URL and gets no credentials.

const BASE = 'https://api.dev.runwayml.com';
const VERSION = '2024-11-06';
const KEY_SETTING = 'runway_api_key';
const TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const TEST_TIMEOUT_MS = 15_000;
const USD_PER_CREDIT = 0.01;

const PROMPT_MAX = 1000;
const SECONDS_MIN = 2;
const SECONDS_MAX = 10;
const DATA_URI_MAX = 5_000_000;

const SEEN = '2026-09-30';

function row(model: string, price_usd: number, label: string): MediaModel {
  return {
    provider: 'runway',
    capability: 'clip',
    model,
    resolution: null,
    unit: 'second',
    price_usd,
    label,
    seen: SEEN,
    // Read on /guides/pricing.md, which the docs name as the only source of prices.
    confirmed: true,
  };
}

// What registry.ts lists for Runway, confirmed against the official pricing page.
export const RUNWAY_REGISTRY_ROWS: readonly MediaModel[] = [
  row('gen4.5', 0.12, 'Gen-4.5'),
  row('gen4_turbo', 0.05, 'Gen-4 Turbo (image to video only)'),
];

// gen4_turbo has an image_to_video body only (/api.md and /guides/models.md).
const TEXT_TO_VIDEO = new Set(['gen4.5']);

// Runway takes a pixel ratio, not an aspect. 1:1 exists only on image_to_video.
const RATIO: Record<MediaAspect, string | null> = { '16:9': '1280:720', '9:16': '720:1280', '1:1': '960:960' };

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

function apiKey(): string {
  return (getSetting(KEY_SETTING) ?? '').trim();
}

// A vendor error can echo what it was sent; nothing leaves here carrying the key.
function clean(text: string): string {
  const key = apiKey();
  let out = redactSecrets(text);
  if (key.length >= 6) out = out.split(key).join('[redacted]');
  return out.slice(0, 500);
}

async function call(method: string, url: string, body: unknown, timeoutMs: number): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey()}`,
    'X-Runway-Version': VERSION,
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function vendorText(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed.error === 'string' && parsed.error) return parsed.error;
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return text || res.statusText;
}

// A non-2xx answer as the seam's error. 400 is the vendor refusing the request;
// a message about credits is the budget running out on Runway's side, which the
// prompt's rules treat as a question for a person (the docs do not name the
// status for that case, so it is matched on the words).
async function httpError(res: Response): Promise<MediaError> {
  const said = clean(await vendorText(res));
  if (res.status === 401 || res.status === 403) {
    return new MediaError('unauthorized', 'Runway rejected the API key; check it in Settings, Integrations.');
  }
  if (res.status === 402 || (res.status === 400 && /credit/i.test(said))) {
    return new MediaError('over_budget', `Runway says the account is out of credits: ${said}`);
  }
  if (res.status === 400) return new MediaError('bad_request', `Runway rejected the request: ${said}`);
  return new MediaError('vendor_timeout', `Runway is unavailable (HTTP ${res.status}): ${said}`);
}

function networkError(err: unknown): MediaError {
  return new MediaError('vendor_timeout', `Runway could not be reached: ${clean(errorMessage(err))}`);
}

function imageUri(file: string): string {
  const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
  if (!type) throw new MediaError('bad_request', 'Runway takes a PNG, JPEG, or WebP reference image.');
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    throw new MediaError('bad_request', 'The reference image could not be read.');
  }
  const uri = `data:${type};base64,${bytes.toString('base64')}`;
  if (uri.length > DATA_URI_MAX) {
    throw new MediaError('bad_request', 'The reference image is too large for Runway (about 3.3 MB at most).');
  }
  return uri;
}

type ClipCall = Extract<MediaCall, { kind: 'clip' }>;

// The request for one clip: text_to_video when there is no reference image and
// the model has that endpoint, image_to_video with the image as first frame
// otherwise. Ratio and duration are per model, never carried across.
export function clipRequest(model: string, call: ClipCall): { path: string; body: Record<string, unknown> } {
  const { req } = call;
  if (req.prompt.length > PROMPT_MAX) {
    throw new MediaError(
      'bad_request',
      `Runway prompts are at most ${PROMPT_MAX} characters; this one is ${req.prompt.length}.`,
    );
  }
  const duration = Math.round(req.seconds);
  if (duration < SECONDS_MIN || duration > SECONDS_MAX) {
    throw new MediaError(
      'bad_request',
      `Runway clips are ${SECONDS_MIN} to ${SECONDS_MAX} seconds; ${req.seconds} was asked for.`,
    );
  }
  const ratio = RATIO[req.aspect];
  if (req.image) {
    const promptImage = [{ uri: imageUri(req.image), position: 'first' }];
    return {
      path: '/v1/image_to_video',
      body: { model, promptText: req.prompt, promptImage, ratio: ratio, duration },
    };
  }
  if (!TEXT_TO_VIDEO.has(model)) {
    throw new MediaError(
      'bad_request',
      `${model} makes video from a still only; pass a reference image or use gen4.5.`,
    );
  }
  if (req.aspect === '1:1') {
    throw new MediaError('bad_request', 'Runway text-to-video is 16:9 or 9:16; use a reference image for 1:1.');
  }
  return { path: '/v1/text_to_video', body: { model, promptText: req.prompt, ratio, duration } };
}

async function start(job: DriverJob): Promise<DriverOutcome> {
  if (job.call.kind !== 'clip') throw new MediaError('no_provider', `Runway cannot make a ${job.call.kind}.`);
  if (!apiKey()) throw new MediaError('unauthorized', 'No Runway API key is set; add it in Settings, Integrations.');
  const { path: endpoint, body } = clipRequest(job.model, job.call);
  let res: Response;
  try {
    res = await call('POST', BASE + endpoint, body, TIMEOUT_MS);
  } catch (err) {
    throw networkError(err);
  }
  if (!res.ok) throw await httpError(res);
  const made = (await res.json().catch(() => null)) as { id?: unknown } | null;
  if (!made || typeof made.id !== 'string' || !made.id) {
    throw new MediaError('vendor_refused', 'Runway accepted the request but returned no task id.');
  }
  return { status: 'running', vendorJobId: made.id };
}

interface TaskBody {
  status?: string;
  failureCode?: string | null;
  failure?: string | null;
  output?: unknown;
  cost?: { credits?: unknown } | null;
}

// A failed task's code (/errors/task-failures.md) as the seam's: moderation and
// quality rejections are refusals a reworded prompt can get past, a bad input
// is a bad request, and an outage or an internal error is worth asking again.
function failure(task: TaskBody): MediaError {
  const code = task.failureCode ?? '';
  const said = clean(task.failure ?? '');
  const detail = `${code || 'no code'}${said ? `: ${said}` : ''}`;
  if (code.startsWith('SAFETY.') || code.startsWith('INPUT_PREPROCESSING.SAFETY.')) {
    return new MediaError('vendor_refused', `Runway's content moderation refused this (${detail}).`);
  }
  if (code.startsWith('INTERNAL.BAD_OUTPUT')) {
    return new MediaError('vendor_refused', `Runway rejected the result (${detail}); reword the prompt.`);
  }
  if (code.startsWith('ASSET.')) {
    return new MediaError('bad_request', `Runway could not use the reference image (${detail}).`);
  }
  return new MediaError('vendor_timeout', `Runway could not finish this (${detail}); ask again later.`);
}

async function download(url: string, dir: string): Promise<string> {
  if (!url.startsWith('https://'))
    throw new MediaError('vendor_refused', 'Runway returned an output that is not an https URL.');
  let res: Response;
  try {
    // Presigned: no credentials go to this host.
    res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch (err) {
    throw networkError(err);
  }
  if (!res.ok) throw new MediaError('vendor_timeout', `Runway's output could not be downloaded (HTTP ${res.status}).`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length) throw new MediaError('vendor_refused', 'Runway returned an empty file.');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'runway-clip.mp4');
  fs.writeFileSync(file, bytes);
  return file;
}

async function poll(job: DriverJob, vendorJobId: string): Promise<DriverOutcome | null> {
  let res: Response;
  try {
    res = await call('GET', `${BASE}/v1/tasks/${encodeURIComponent(vendorJobId)}`, undefined, TIMEOUT_MS);
  } catch (err) {
    // A dropped connection mid-wait is not the end of the job: ask again.
    log.warn(`runway task poll failed: ${clean(errorMessage(err))}`);
    return null;
  }
  if (res.status === 404) throw new VendorForgotError(`Runway has no task ${vendorJobId}`);
  if (res.status === 429 || res.status >= 500) return null;
  if (!res.ok) throw await httpError(res);
  const task = (await res.json().catch(() => ({}))) as TaskBody;
  switch (task.status) {
    case 'SUCCEEDED': {
      const url = Array.isArray(task.output) ? task.output.find((u): u is string => typeof u === 'string') : undefined;
      if (!url) throw new MediaError('vendor_refused', 'Runway finished but returned no output.');
      const file = await download(url, job.dir);
      const credits = typeof task.cost?.credits === 'number' ? task.cost.credits : null;
      const seconds = job.call.kind === 'clip' ? Math.round(job.call.req.seconds) : null;
      return {
        status: 'done',
        file,
        mediaType: 'video/mp4',
        seconds,
        ...(credits === null ? {} : { costUsd: Math.round(credits * USD_PER_CREDIT * 10_000) / 10_000 }),
      };
    }
    case 'FAILED':
      throw failure(task);
    case 'CANCELLED':
      throw new MediaError('vendor_refused', 'Runway cancelled this task.');
    default:
      // PENDING, THROTTLED (queued behind the rate limit, not an error), RUNNING.
      return null;
  }
}

// The Settings button: GET /v1/organization is free and needs only the key.
async function test(): Promise<DriverTestResult> {
  if (!apiKey()) return { ok: false, message: 'No Runway API key is set.' };
  let res: Response;
  try {
    res = await call('GET', `${BASE}/v1/organization`, undefined, TEST_TIMEOUT_MS);
  } catch (err) {
    return { ok: false, message: `Runway could not be reached: ${clean(errorMessage(err))}` };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, message: 'Runway rejected the API key; check it and try again.' };
  }
  if (!res.ok) return { ok: false, message: `Runway answered HTTP ${res.status}.` };
  const org = (await res.json().catch(() => null)) as { creditBalance?: unknown } | null;
  const credits = typeof org?.creditBalance === 'number' ? org.creditBalance : null;
  if (credits === null) return { ok: true, message: 'Runway accepted the API key.' };
  const dollars = (credits * USD_PER_CREDIT).toFixed(2);
  return { ok: true, message: `Runway accepted the API key. Credit balance: ${credits} credits ($${dollars}).` };
}

export const runwayDriver: MediaDriver = {
  id: 'runway',
  capabilities: ['clip'],
  connected: () => apiKey().length > 0,
  start,
  poll,
  // Runway documents task status updates at most every 5 s.
  pollMs: 5_000,
  test,
};
