import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import type { MediaAspect } from '@friday/shared';
import { VendorForgotError, type DriverJob, type DriverOutcome, type MediaCall, type MediaDriver } from '../types.js';
import { fakeMp4 } from './fakeMp4.js';

// The Fake driver: the "Dry run" choice in a project's Video settings and what
// every server test uses (docs/video-plan.md, Sub-project 4). Free and
// deterministic - the same request always makes the same bytes - and every
// file is small but real: a PNG of one colour, an H.264 MP4 of that colour for
// as long as was asked, and a WAV of silence. The colour comes from the prompt,
// so two scenes read as two different placeholders in a cut.

const STILL_SIZE: Record<MediaAspect, [number, number]> = {
  '16:9': [1280, 720],
  '9:16': [720, 1280],
  '1:1': [1080, 1080],
};

// Clips stay tiny: the dry run is about timing and layout, not pixels.
const CLIP_SIZE: Record<MediaAspect, [number, number]> = {
  '16:9': [128, 72],
  '9:16': [72, 128],
  '1:1': [96, 96],
};

const MAX_SECONDS = 600;
const WAV_RATE = 8000;
// Speech at about 150 words a minute.
const WORDS_PER_SECOND = 2.5;

function colour(seed: string): [number, number, number] {
  const h = crypto.createHash('sha256').update(seed).digest();
  // Kept away from black and white so a placeholder never reads as a gap.
  return [48 + (h[0] % 160), 48 + (h[1] % 160), 48 + (h[2] % 160)];
}

export function fakePng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const png = new PNG({ width, height, colorType: 2 });
  for (let i = 0; i < width * height; i++) {
    png.data[i * 4] = rgb[0];
    png.data[i * 4 + 1] = rgb[1];
    png.data[i * 4 + 2] = rgb[2];
    png.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(png, { colorType: 2 });
}

// 8 kHz, 8-bit, mono silence: the smallest WAV every player takes.
export function fakeWav(seconds: number): Buffer {
  const samples = Math.max(1, Math.round(seconds * WAV_RATE));
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + samples, 4);
  head.write('WAVE', 8, 'latin1');
  head.write('fmt ', 12, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // PCM
  head.writeUInt16LE(1, 22); // mono
  head.writeUInt32LE(WAV_RATE, 24);
  head.writeUInt32LE(WAV_RATE, 28); // byte rate
  head.writeUInt16LE(1, 32); // block align
  head.writeUInt16LE(8, 34); // bits per sample
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(samples, 40);
  return Buffer.concat([head, Buffer.alloc(samples, 0x80)]);
}

function clampSeconds(s: number): number {
  return Math.min(MAX_SECONDS, Math.max(1, Math.round(s * 10) / 10));
}

export function speechSeconds(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return clampSeconds(words / WORDS_PER_SECOND);
}

function make(call: MediaCall): { bytes: Buffer; ext: string; mediaType: string; seconds: number | null } {
  switch (call.kind) {
    case 'still': {
      const [w, h] = STILL_SIZE[call.req.aspect];
      return { bytes: fakePng(w, h, colour(call.req.prompt)), ext: '.png', mediaType: 'image/png', seconds: null };
    }
    case 'clip': {
      const [w, h] = CLIP_SIZE[call.req.aspect];
      const seconds = clampSeconds(call.req.seconds);
      const bytes = fakeMp4(w, h, seconds, colour(call.req.prompt));
      return { bytes, ext: '.mp4', mediaType: 'video/mp4', seconds };
    }
    case 'voice': {
      const seconds = speechSeconds(call.req.text);
      return { bytes: fakeWav(seconds), ext: '.wav', mediaType: 'audio/wav', seconds };
    }
    case 'music': {
      const seconds = clampSeconds(call.req.seconds);
      return { bytes: fakeWav(seconds), ext: '.wav', mediaType: 'audio/wav', seconds };
    }
  }
}

function write(job: DriverJob): DriverOutcome {
  const made = make(job.call);
  fs.mkdirSync(job.dir, { recursive: true });
  const file = path.join(job.dir, `fake-${job.call.kind}${made.ext}`);
  fs.writeFileSync(file, made.bytes);
  return { status: 'done', file, mediaType: made.mediaType, seconds: made.seconds, costUsd: 0 };
}

// A vendor job id the Fake driver hands out is `fake:<job id>`; any other id is
// one it has "forgotten", which is how a test reaches the boot-resume failure.
export const FAKE_VENDOR_PREFIX = 'fake:';

export const fakeDriver: MediaDriver = {
  id: 'fake',
  capabilities: ['clip', 'still', 'voice', 'music'],
  connected: () => true,
  start: job => Promise.resolve(write(job)),
  poll: (job, vendorJobId) => {
    if (!vendorJobId.startsWith(FAKE_VENDOR_PREFIX)) {
      return Promise.reject(new VendorForgotError(`the Fake vendor has no job ${vendorJobId}`));
    }
    return Promise.resolve(write(job));
  },
  test: () => Promise.resolve({ ok: true, message: 'The Fake driver needs no key and is always ready.' }),
};
