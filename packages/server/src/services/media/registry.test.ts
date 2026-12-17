import { test } from 'vitest';
import assert from 'node:assert/strict';
import { REGISTRY, estimate, lookup } from './registry.js';
import type { MediaCall } from './types.js';

// The registry prices by model and resolution (docs/video-plan.md, Sub-project
// 4): Veo and Kling charge per second at a rate that depends on resolution,
// Lyria per song, ElevenLabs per thousand characters or per minute.

const clip = (seconds: number): MediaCall => ({
  kind: 'clip',
  req: { prompt: 'x', seconds, aspect: '16:9', resolution: null, image: null },
});

test('Veo is priced per second at the resolution asked for, and a model defaults to its first resolution', () => {
  const at = (model: string, res: string | null) => lookup('google', 'clip', model, res);
  assert.deepEqual(
    {
      fast1080: [
        at('veo-3.1-fast-generate-preview', '1080p').price_usd,
        estimate(at('veo-3.1-fast-generate-preview', '1080p'), clip(8)),
      ],
      fast4k: estimate(at('veo-3.1-fast-generate-preview', '4K'), clip(8)),
      lite720: estimate(at('veo-3.1-lite-generate-preview', '720p'), clip(6)),
      standardDefault: [at('veo-3.1-generate-preview', null).resolution, lookup('google', 'clip', null, null).model],
      klingDefault: lookup('kling', 'clip', null, null).resolution,
    },
    {
      fast1080: [0.12, 0.96],
      fast4k: 2.4,
      lite720: 0.3,
      standardDefault: ['720p', 'veo-3.1-generate-preview'],
      klingDefault: '720p',
    },
  );
});

test('a resolution or model the registry does not list is a bad request naming what it does list', () => {
  assert.throws(
    () => lookup('google', 'clip', 'veo-3.1-lite-generate-preview', '4k'),
    (e: any) => e.code === 'bad_request' && /offers 720p, 1080p/.test(e.message),
  );
  assert.throws(
    () => lookup('google', 'clip', 'sora-2', null),
    (e: any) => e.code === 'bad_request' && /veo-3\.1-generate-preview/.test(e.message),
  );
  assert.throws(
    () => lookup('openai', 'clip', null, null),
    (e: any) => e.code === 'no_provider',
  );
});

test('speech is priced per thousand characters, music per minute or per song, and sound effects by their own model', () => {
  const voice: MediaCall = { kind: 'voice', req: { text: 'a'.repeat(2500), voice: null } };
  const music = (seconds: number, sfx = false): MediaCall => ({
    kind: 'music',
    req: { prompt: 'x', seconds, sound_effect: sfx },
  });
  const sfx = lookup('elevenlabs', 'music', null, null, true);
  assert.deepEqual(
    {
      v3: estimate(lookup('elevenlabs', 'voice', 'eleven_v3', null), voice),
      musicDefault: [
        lookup('elevenlabs', 'music', null, null).model,
        estimate(lookup('elevenlabs', 'music', null, null), music(120)),
      ],
      sfx: [sfx.model, estimate(sfx, music(30, true))],
      lyriaSong: estimate(lookup('google', 'music', 'lyria-3.5', null), music(90)),
      lyriaClip: estimate(lookup('google', 'music', 'lyria-3-clip-preview', null), music(90)),
    },
    {
      v3: 0.2,
      musicDefault: ['music_v1', 0.3],
      sfx: ['eleven_text_to_sound_v2', 0.06],
      lyriaSong: 0.08,
      lyriaClip: 0.04,
    },
  );
});

test('every Fake row is free, Kling stays unverified, and every driver has its rows in the registry', () => {
  const providers = new Set(REGISTRY.map(m => m.provider));
  assert.deepEqual(
    {
      fakeFree: REGISTRY.filter(m => m.provider === 'fake').every(m => m.price_usd === 0),
      klingConfirmed: REGISTRY.filter(m => m.provider === 'kling').map(m => m.confirmed),
      runwayConfirmed: REGISTRY.filter(m => m.provider === 'runway').every(m => m.confirmed),
      oneRowPerKey: new Set(REGISTRY.map(m => `${m.provider}/${m.model}/${m.resolution}`)).size === REGISTRY.length,
      providers: [...providers].sort(),
      noOldSfxId: REGISTRY.some(m => m.model === 'sound_effects'),
    },
    {
      fakeFree: true,
      klingConfirmed: [false, false, false],
      runwayConfirmed: true,
      oneRowPerKey: true,
      providers: ['elevenlabs', 'fake', 'google', 'kling', 'local', 'openai', 'runway'],
      noOldSfxId: false,
    },
  );
});
