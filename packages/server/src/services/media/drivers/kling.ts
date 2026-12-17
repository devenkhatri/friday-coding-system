import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MediaModel } from '@friday/shared';
import { getSetting } from '../../../db.js';
import { log } from '../../../log.js';
import { redactSecrets } from '../../../util.js';
import {
  MediaError,
  VendorForgotError,
  type DriverJob,
  type DriverOutcome,
  type DriverTestResult,
  type MediaDriver,
} from '../types.js';

// The Kling driver: clips only (docs/video-plan.md, Sub-project 4). Built from
// the vendor's documentation with no live call. Kling's developer site
// (https://kling.ai/document-api/apiReference/commonInfo and .../model/textToVideo)
// renders client-side, so the wire shapes below were read from copies of it:
//   authentication  AccessKey + SecretKey signed into an HS256 JWT, iss = the
//                   AccessKey, exp = now + 1800, nbf = now - 5, sent as
//                   `Authorization: Bearer <jwt>` (RFC 7519; 1003/1004 are nbf/exp)
//   base URL        https://api.klingai.com  (the newer API-key endpoints on
//                   api-singapore.klingai.com are a different scheme, not used)
//   create          POST /v1/videos/text2video and /v1/videos/image2video with
//                   model_name, prompt, mode (std | pro), duration (a string of
//                   seconds), aspect_ratio, and for image2video `image` (raw base64)
//   query           GET  /v1/videos/{text2video|image2video}/{task_id}
//                   -> data.task_status submitted | processing | succeed | failed,
//                   data.task_result.videos[0].url and .duration
//   every reply     { code, message, request_id, data }; code 0 is success
// Not checkable against Kling's own pages: the "4k" mode value, the 3 to 15
// second range of kling-v3, and the task-list route test() uses. A driver never
// writes a key or a token to a message or a log.

const BASE = 'https://api.klingai.com';
const ACCESS_SETTING = 'kling_access_key';
const SECRET_SETTING = 'kling_secret_key';
const TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const TEST_TIMEOUT_MS = 15_000;
const TOKEN_TTL_S = 1800;
const TOKEN_SKEW_S = 5;
const MIN_SECONDS = 3;
const MAX_SECONDS = 15;
// Kling refuses a reference image over 10 MB.
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const SEEN = '2026-09-30';
const row = (resolution: string, price_usd: number, label: string): MediaModel => ({
  provider: 'kling',
  capability: 'clip',
  model: 'kling-v3',
  resolution,
  unit: 'second',
  price_usd,
  label,
  seen: SEEN,
  // The prices are a third-party guide's; Kling's own pricing page
  // (kling.ai/dev/pricing) could not be read, so none is confirmed.
  confirmed: false,
});

export const KLING_REGISTRY_ROWS: readonly MediaModel[] = [
  row('720p', 0.1764, 'Kling v3 (std)'),
  row('1080p', 0.2352, 'Kling v3 (pro)'),
  row('4k', 0.441, 'Kling v3 (4K)'),
];

// The seam keys a price on resolution; Kling keys it on mode.
const MODE_FOR: Record<string, string> = { '720p': 'std', '1080p': 'pro', '4k': '4k' };

function b64url(input: string): string {
  return Buffer.from(input).toString('base64url');
}

// RFC 7519 HS256 token as Kling documents it. `nowSec` is injectable for tests.
export function signKlingJwt(accessKey: string, secretKey: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iss: accessKey, exp: nowSec + TOKEN_TTL_S, nbf: nowSec - TOKEN_SKEW_S }));
  const sig = crypto.createHmac('sha256', secretKey).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

interface Keys {
  ak: string;
  sk: string;
}

function keys(): Keys {
  const ak = getSetting(ACCESS_SETTING)?.trim() ?? '';
  const sk = getSetting(SECRET_SETTING)?.trim() ?? '';
  if (!ak || !sk) {
    throw new MediaError(
      'unauthorized',
      'Kling needs an AccessKey and a SecretKey: add them in Settings, Integrations.',
    );
  }
  return { ak, sk };
}

function scrub(text: string, k: Keys): string {
  let out = text;
  for (const secret of [k.ak, k.sk]) if (secret.length >= 6) out = out.split(secret).join('[redacted]');
  return redactSecrets(out).slice(0, 300);
}

interface Envelope {
  code?: number;
  message?: string;
  data?: {
    task_id?: string;
    task_status?: string;
    task_status_msg?: string;
    task_result?: { videos?: { url?: string; duration?: string | number }[] };
  } | null;
}

// Kling's business codes (https://kling.ai/document-api/apiReference/commonInfo,
// "Error codes"): 100x authentication, 1100 to 1103 account and quota, 12xx bad
// parameters, 13xx policy and rate limits, 5xxx Kling's own trouble.
export function mapFailure(httpStatus: number, code: number | undefined, message: string, k: Keys): MediaError {
  const text = scrub(message || `HTTP ${httpStatus}`, k);
  const c = code ?? 0;
  if ((c >= 1000 && c <= 1004) || c === 1103 || c === 1304 || httpStatus === 401) {
    return new MediaError(
      'unauthorized',
      `Kling rejected the keys (${c || httpStatus}): check them in Settings, Integrations.`,
    );
  }
  if (c >= 1100 && c <= 1102) return new MediaError('vendor_refused', `Kling account cannot generate (${c}): ${text}`);
  if (c === 1300 || c === 1301) return new MediaError('vendor_refused', `Kling refused the request (${c}): ${text}`);
  if (c === 1302 || c === 1303 || c >= 5000 || httpStatus === 429 || httpStatus >= 500) {
    return new MediaError('vendor_timeout', `Kling is busy or unavailable (${c || httpStatus}): ${text}`);
  }
  return new MediaError('bad_request', `Kling rejected the request (${c || httpStatus}): ${text}`);
}

async function call(
  k: Keys,
  method: 'GET' | 'POST',
  route: string,
  body?: unknown,
  timeoutMs = TIMEOUT_MS,
): Promise<Envelope> {
  const shown = route.split('?')[0].replace(/\/[0-9A-Za-z%-]{12,}$/, '/{id}');
  let res: Response;
  try {
    res = await fetch(`${BASE}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${signKlingJwt(k.ak, k.sk)}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    const why = name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : 'could not be reached';
    log.warn(`Kling ${method} ${shown} ${why}`);
    throw new MediaError('vendor_timeout', `Kling ${why}.`);
  }
  const env = ((await res.json().catch(() => ({}))) ?? {}) as Envelope;
  if (!res.ok || (env.code !== undefined && env.code !== 0)) {
    if (env.code === 1203) throw new VendorForgotError('Kling has no such task');
    const failure = mapFailure(res.status, env.code, env.message ?? '', k);
    log.warn(`Kling ${method} ${shown} failed: ${failure.code}`);
    throw failure;
  }
  return env;
}

function clampSeconds(n: number): number {
  return Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Math.round(n)));
}

function readImage(file: string): string {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    throw new MediaError('bad_request', `The reference image ${path.basename(file)} could not be read.`);
  }
  if (bytes.length > MAX_IMAGE_BYTES) throw new MediaError('bad_request', 'Kling takes reference images up to 10 MB.');
  return bytes.toString('base64');
}

function kindOf(job: DriverJob): 'text2video' | 'image2video' {
  return job.call.kind === 'clip' && job.call.req.image ? 'image2video' : 'text2video';
}

async function start(job: DriverJob): Promise<DriverOutcome> {
  const c = job.call;
  if (c.kind !== 'clip') throw new MediaError('no_provider', `Kling cannot make a ${c.kind}.`);
  const k = keys();
  const mode = MODE_FOR[(c.req.resolution ?? '720p').toLowerCase()];
  if (!mode) throw new MediaError('bad_request', `Kling has no ${c.req.resolution} mode; it offers 720p, 1080p, 4k.`);
  const kind = kindOf(job);
  const body: Record<string, unknown> = {
    model_name: job.model,
    prompt: c.req.prompt,
    mode,
    duration: String(clampSeconds(c.req.seconds)),
    ...(kind === 'text2video' ? { aspect_ratio: c.req.aspect } : { image: readImage(c.req.image as string) }),
  };
  const env = await call(k, 'POST', `/v1/videos/${kind}`, body);
  const id = env.data?.task_id;
  if (!id) throw new MediaError('vendor_refused', 'Kling accepted the request but returned no task id.');
  return { status: 'running', vendorJobId: id };
}

async function download(url: string, job: DriverJob, secs: number): Promise<DriverOutcome> {
  if (!url.startsWith('https://')) {
    throw new MediaError('vendor_refused', 'Kling returned a video link that is not HTTPS.');
  }
  let res: Response;
  try {
    // The result link is public; the token is deliberately not sent to it.
    res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch {
    throw new MediaError('vendor_timeout', 'The finished Kling video could not be downloaded.');
  }
  if (!res.ok) throw new MediaError('vendor_timeout', `Kling video download failed (${res.status}).`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length) throw new MediaError('vendor_refused', 'Kling returned an empty video file.');
  fs.mkdirSync(job.dir, { recursive: true });
  const file = path.join(job.dir, 'kling-clip.mp4');
  fs.writeFileSync(file, bytes);
  return { status: 'done', file, mediaType: 'video/mp4', seconds: secs };
}

async function poll(job: DriverJob, vendorJobId: string): Promise<DriverOutcome | null> {
  const k = keys();
  const env = await call(k, 'GET', `/v1/videos/${kindOf(job)}/${encodeURIComponent(vendorJobId)}`);
  const d = env.data;
  if (d?.task_status === 'failed') {
    const why = scrub(d.task_status_msg ?? 'no reason given', k);
    throw new MediaError('vendor_refused', `Kling could not make this clip: ${why}`);
  }
  if (d?.task_status !== 'succeed') return null;
  const video = d.task_result?.videos?.[0];
  if (!video?.url) throw new MediaError('vendor_refused', 'Kling finished but returned no video.');
  const reported = Number(video.duration);
  const asked = job.call.kind === 'clip' ? clampSeconds(job.call.req.seconds) : 0;
  return download(video.url, job, Number.isFinite(reported) && reported > 0 ? reported : asked);
}

// The task list costs nothing and needs a valid token, so it tells a bad key
// apart from a network failure.
async function test(): Promise<DriverTestResult> {
  let k: Keys;
  try {
    k = keys();
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'Kling is not set up.' };
  }
  try {
    await call(k, 'GET', '/v1/videos/text2video?pageNum=1&pageSize=1', undefined, TEST_TIMEOUT_MS);
    return { ok: true, message: 'Kling accepted the keys.' };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Kling could not be reached.';
    // An account problem still proves the keys signed in.
    if (err instanceof MediaError && err.code === 'vendor_refused') {
      return { ok: true, message: `Kling accepted the keys, but the account says: ${message}` };
    }
    return { ok: false, message };
  }
}

export const klingDriver: MediaDriver = {
  id: 'kling',
  capabilities: ['clip'],
  connected: () => !!getSetting(ACCESS_SETTING)?.trim() && !!getSetting(SECRET_SETTING)?.trim(),
  start,
  poll,
  test,
};
