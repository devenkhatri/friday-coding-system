import type { ProviderId } from '@friday/shared';
import type { MediaDriver } from '../types.js';
import { elevenLabsDriver } from './elevenlabs.js';
import { fakeDriver } from './fake.js';
import { googleDriver } from './google.js';
import { klingDriver } from './kling.js';
import { localDriver } from './local.js';
import { openaiDriver } from './openai.js';
import { runwayDriver } from './runway.js';

// One module per provider (docs/video-plan.md, Sub-project 4, "Drivers"). A
// provider with no entry answers every request with `no_provider`.
const DRIVERS: Partial<Record<ProviderId, MediaDriver>> = {
  fake: fakeDriver,
  google: googleDriver,
  elevenlabs: elevenLabsDriver,
  runway: runwayDriver,
  kling: klingDriver,
  openai: openaiDriver,
  local: localDriver,
};

export function driverFor(id: ProviderId): MediaDriver | null {
  return DRIVERS[id] ?? null;
}
