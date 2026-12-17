import fs from 'node:fs';
import path from 'node:path';
import { asRecord, str, truncate } from '../../../../util.js';
import { MediaError, type DriverJob, type DriverOutcome } from '../../types.js';
import { baseUrl, request } from './http.js';

// Voice through an OpenAI-compatible speech server, Kokoro-FastAPI v0.8.0 by
// default (https://github.com/remsky/Kokoro-FastAPI, seen 2026-09-30):
// POST /v1/audio/speech with { model: "kokoro", input, voice, response_format }
// answers the audio bytes, and GET /v1/audio/voices lists the voices. It is
// synchronous, so the driver answers `done` from start() with no polling.

const WHAT = 'The speech server';
export const SPEECH_MODEL = 'kokoro';
export const DEFAULT_VOICE = 'af_bella';

// The URL may be given with or without the /v1 the OpenAI SDKs are pointed at.
export function speechBase(raw: string | null): string {
  return baseUrl(raw, WHAT).replace(/\/v1$/, '');
}

// WAV is asked for because its header gives the exact length: a byte rate at
// offset 28, and the audio after a 44 byte header.
export function wavSeconds(bytes: Buffer): number | null {
  if (bytes.length < 45 || bytes.toString('latin1', 0, 4) !== 'RIFF') return null;
  const rate = bytes.readUInt32LE(28);
  if (!rate) return null;
  return Math.round(((bytes.length - 44) / rate) * 10) / 10;
}

export async function speak(base: string, job: DriverJob, text: string, voice: string | null): Promise<DriverOutcome> {
  const res = await request(
    WHAT,
    `${base}/v1/audio/speech`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: SPEECH_MODEL,
        input: text,
        voice: voice || DEFAULT_VOICE,
        response_format: 'wav',
      }),
    },
    120_000,
  );
  if (!res.ok) {
    const body = truncate(await res.text().catch(() => ''), 300);
    const bad = res.status === 400 || res.status === 404 || res.status === 422;
    throw new MediaError(
      bad ? 'bad_request' : 'vendor_refused',
      `${WHAT} refused this (HTTP ${res.status})${body ? `: ${body}` : ''}. Voice "${voice || DEFAULT_VOICE}" may not exist there.`,
    );
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length) throw new MediaError('vendor_refused', `${WHAT} answered with no audio.`);
  fs.mkdirSync(job.dir, { recursive: true });
  const file = path.join(job.dir, 'local-voice.wav');
  fs.writeFileSync(file, bytes);
  return { status: 'done', file, mediaType: 'audio/wav', seconds: wavSeconds(bytes), costUsd: 0 };
}

// The Settings test: the server answers, and how many voices it lists.
export async function testSpeech(raw: string): Promise<string> {
  const base = speechBase(raw);
  const res = await request(WHAT, `${base}/v1/audio/voices`);
  if (!res.ok) return `The speech server answers at ${base} (voice list: HTTP ${res.status}).`;
  const body = (await res.json().catch(() => null)) as unknown;
  const voices = asRecord(body).voices;
  const n = Array.isArray(voices) ? voices.filter(v => str(v) || str(asRecord(v).id)).length : 0;
  return `The speech server answers at ${base}${n ? ` with ${n} voices` : ''}.`;
}
