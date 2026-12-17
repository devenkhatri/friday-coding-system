import type { Capability, MediaModel, MediaPriceUnit, ProviderId } from '@friday/shared';
import { ELEVENLABS_REGISTRY_ROWS } from './drivers/elevenlabs.js';
import { GOOGLE_MODELS } from './drivers/google.js';
import { KLING_REGISTRY_ROWS } from './drivers/kling.js';
import { LOCAL_MODELS } from './drivers/local.js';
import { OPENAI_REGISTRY } from './drivers/openai.js';
import { RUNWAY_REGISTRY_ROWS } from './drivers/runway.js';
import { MediaError, type MediaCall } from './types.js';

// Every provider's models per capability, with the per-unit price estimates and
// the budget are built from, keyed on model and resolution: Veo and Kling price
// each resolution differently (docs/video-plan.md, Sub-project 4, "The seam").
//
// Fake's rows live here; every vendor's rows are exported by its driver
// (drivers/<vendor>.ts) so the id, the price and the `confirmed` flag sit next
// to the code that sends them. Drivers never import this module, so the import
// runs one way. The first model of a provider and capability is that provider's
// default, and a request with no resolution is priced at the resolution the
// driver sends (DEFAULT_RESOLUTION), not by row order.

const SEEN = '2026-09-30';

// The resolution a driver sends when the request names none (Veo's API default,
// Kling's std mode), so lookup prices what is actually sent.
const DEFAULT_RESOLUTION: Partial<Record<ProviderId, string>> = { google: '720p', kling: '720p' };

function row(
  provider: ProviderId,
  capability: Capability,
  model: string,
  resolution: string | null,
  unit: MediaPriceUnit,
  price_usd: number,
  label: string,
  extra: { confirmed?: boolean; sound_effect?: boolean } = {},
): MediaModel {
  return {
    provider,
    capability,
    model,
    resolution,
    unit,
    price_usd,
    label,
    seen: SEEN,
    confirmed: extra.confirmed ?? false,
    ...(extra.sound_effect ? { sound_effect: true } : {}),
  };
}

export const REGISTRY: readonly MediaModel[] = [
  // Fake: the Dry run choice. Free, deterministic, and what every test uses.
  row('fake', 'clip', 'fake-clip', null, 'second', 0, 'Dry run clip', { confirmed: true }),
  row('fake', 'still', 'fake-still', null, 'image', 0, 'Dry run still', { confirmed: true }),
  row('fake', 'voice', 'fake-voice', null, 'kchar', 0, 'Dry run voice', { confirmed: true }),
  row('fake', 'music', 'fake-music', null, 'minute', 0, 'Dry run music', { confirmed: true }),
  row('fake', 'music', 'fake-sfx', null, 'minute', 0, 'Dry run sound effect', {
    confirmed: true,
    sound_effect: true,
  }),

  // Vendor rows come from each driver, which owns its ids, prices and flags.
  ...GOOGLE_MODELS,
  ...ELEVENLABS_REGISTRY_ROWS,
  ...RUNWAY_REGISTRY_ROWS,
  ...KLING_REGISTRY_ROWS,
  ...OPENAI_REGISTRY,
  ...LOCAL_MODELS,
];

export function modelsFor(provider: ProviderId, capability: Capability): MediaModel[] {
  return REGISTRY.filter(m => m.provider === provider && m.capability === capability);
}

function names(rows: MediaModel[]): string {
  return [...new Set(rows.map(r => r.model))].join(', ');
}

// The registry row a request is priced by. No model means the provider's
// default for the capability (its sound-effect model when one is asked for);
// no resolution means the resolution the driver sends by default (else the model's first). A model or resolution the registry
// does not list is a bad request naming what it does list.
export function lookup(
  provider: ProviderId,
  capability: Capability,
  model: string | null | undefined,
  resolution: string | null | undefined,
  soundEffect = false,
): MediaModel {
  const all = modelsFor(provider, capability);
  if (!all.length) throw new MediaError('no_provider', `${provider} has no ${capability} models.`);
  const kind = all.filter(m => !!m.sound_effect === soundEffect);
  const name = model?.trim() || kind[0]?.model;
  if (!name) throw new MediaError('bad_request', `${provider} makes no sound effects.`);
  const rows = all.filter(m => m.model === name);
  if (!rows.length) {
    throw new MediaError('bad_request', `${provider} has no ${capability} model "${name}"; it has ${names(all)}.`);
  }
  if (!resolution) {
    const def = DEFAULT_RESOLUTION[provider];
    return rows.find(m => m.resolution === def) ?? rows[0];
  }
  const hit = rows.find(m => (m.resolution ?? '').toLowerCase() === resolution.trim().toLowerCase());
  if (hit) return hit;
  const offered = rows.map(m => m.resolution).filter(Boolean);
  if (!offered.length) return rows[0];
  throw new MediaError('bad_request', `${name} has no price at ${resolution}; it offers ${offered.join(', ')}.`);
}

// The billable quantity of a call in the row's unit.
function quantity(unit: MediaPriceUnit, call: MediaCall): number {
  switch (unit) {
    case 'second':
      return call.kind === 'clip' || call.kind === 'music' ? call.req.seconds : 0;
    case 'minute':
      return call.kind === 'clip' || call.kind === 'music' ? call.req.seconds / 60 : 0;
    case 'kchar':
      return call.kind === 'voice' ? call.req.text.length / 1000 : 0;
    case 'image':
    case 'song':
    case 'clip':
      return 1;
  }
}

// What a call is expected to cost, in dollars, rounded to a hundredth of a cent.
export function estimate(model: MediaModel, call: MediaCall): number {
  return Math.round(model.price_usd * quantity(model.unit, call) * 10_000) / 10_000;
}
