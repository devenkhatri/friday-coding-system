import {
  CAPABILITY_SETTING,
  MEDIA_CAPABILITIES,
  MEDIA_PROVIDERS,
  type Capability,
  type MediaChoice,
  type ProjectVideoSettings,
} from '@friday/shared';
import { update } from '../../db.js';
import { HttpError } from '../../util.js';
import { modelsFor } from './registry.js';

// Writing projects.video from the project's Video tab. The read side is
// projectVideoSettings() in settings.ts, which is deliberately tolerant; this
// side is strict, because a person just typed it.

const MAX_BUDGET_USD = 1000;

function normalizeChoice(kind: Capability, value: unknown): MediaChoice | null {
  if (value === null || value === undefined) return null;
  const label = CAPABILITY_SETTING[kind];
  if (typeof value !== 'object') throw new HttpError(400, `${label} must be a provider and a model, or null`);
  const v = value as Record<string, unknown>;
  const provider = MEDIA_PROVIDERS.find(p => p === v.provider);
  if (!provider) throw new HttpError(400, `${label}: unknown provider`);
  const model = typeof v.model === 'string' ? v.model.trim() : '';
  if (!modelsFor(provider, kind).some(m => m.model === model && !m.sound_effect)) {
    throw new HttpError(400, `${label}: ${provider} has no ${kind} model "${model}"`);
  }
  const voice = kind === 'voice' && typeof v.voice_id === 'string' ? v.voice_id.trim().slice(0, 120) : '';
  return { provider, model, ...(voice ? { voice_id: voice } : {}) };
}

export function normalizeVideoSettings(input: unknown): ProjectVideoSettings {
  if (!input || typeof input !== 'object') throw new HttpError(400, 'video settings must be an object');
  const v = input as Record<string, unknown>;
  const budget = v.budget_usd;
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget < 0 || budget > MAX_BUDGET_USD) {
    throw new HttpError(400, `budget must be 0 to ${MAX_BUDGET_USD} dollars`);
  }
  const out: ProjectVideoSettings = { footage: null, stills: null, voice: null, music: null, budget_usd: budget };
  for (const kind of MEDIA_CAPABILITIES) {
    out[CAPABILITY_SETTING[kind]] = normalizeChoice(kind, v[CAPABILITY_SETTING[kind]]);
  }
  return out;
}

// Validates and stores the whole object; a field nobody mentions is no choice.
export function saveVideoSettings(projectId: number, input: unknown): void {
  update('projects', projectId, { video: JSON.stringify(normalizeVideoSettings(input)) });
}
