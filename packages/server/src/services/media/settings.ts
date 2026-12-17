import {
  CAPABILITY_SETTING,
  DEFAULT_MEDIA_BUDGET_USD,
  MEDIA_PROVIDERS,
  type Capability,
  type MediaChoice,
  type MediaModel,
  type ProjectVideoSettings,
  type ProviderId,
} from '@friday/shared';
import { getSetting, one, parseJson } from '../../db.js';
import type { ProjectRow } from '../../db/rows.js';
import { redactSecrets } from '../../util.js';
import { driverFor } from './drivers/index.js';
import { lookup } from './registry.js';
import { MediaError, type MediaDriver } from './types.js';

// What a provider is called wherever a person reads it: Settings, an error, a prompt.
export const PROVIDER_LABEL: Record<ProviderId, string> = {
  google: 'Google',
  elevenlabs: 'ElevenLabs',
  runway: 'Runway',
  kling: 'Kling',
  openai: 'OpenAI',
  local: 'Local',
  fake: 'Dry run',
};

// The instance settings that hold a provider's secrets (docs/video-plan.md,
// Sub-project 4, "Keys and settings"). Read only by drivers, on the server;
// never put in a response, a log line, a prompt, or a stage's environment.
export const MEDIA_KEY_SETTINGS = [
  'gemini_api_key',
  'openai_api_key',
  'elevenlabs_api_key',
  'runway_api_key',
  'kling_access_key',
  'kling_secret_key',
] as const;

// A vendor's error can echo the request it refused, key and all (Gemini takes
// its key as a query parameter); every message that leaves this module goes
// through here first.
export function scrubKeys(text: string): string {
  let out = redactSecrets(text);
  for (const name of MEDIA_KEY_SETTINGS) {
    const value = getSetting(name);
    if (value && value.length >= 6) out = out.split(value).join('[redacted]');
  }
  return out;
}

function choice(value: unknown): MediaChoice | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const provider = MEDIA_PROVIDERS.find(p => p === v.provider);
  if (!provider || typeof v.model !== 'string' || !v.model.trim()) return null;
  const voice = typeof v.voice_id === 'string' && v.voice_id.trim() ? v.voice_id.trim() : null;
  return { provider, model: v.model.trim(), ...(voice ? { voice_id: voice } : {}) };
}

// projects.video, read tolerantly: a missing or malformed field is no choice,
// and a missing or nonsensical budget is the default.
export function projectVideoSettings(projectId: number): ProjectVideoSettings {
  const row = one<Pick<ProjectRow, 'video'>>('SELECT video FROM projects WHERE id = ?', projectId);
  const raw = parseJson<Record<string, unknown> | null>(row?.video ?? null, null) ?? {};
  const budget = typeof raw.budget_usd === 'number' && raw.budget_usd >= 0 ? raw.budget_usd : DEFAULT_MEDIA_BUDGET_USD;
  return {
    footage: choice(raw.footage),
    stills: choice(raw.stills),
    voice: choice(raw.voice),
    music: choice(raw.music),
    budget_usd: budget,
  };
}

export interface ProviderAsk {
  provider?: ProviderId | null;
  model?: string | null;
  resolution?: string | null;
  soundEffect?: boolean;
  voice?: string | null;
}

export interface ResolvedProvider {
  driver: MediaDriver;
  model: MediaModel;
  voice: string | null;
}

// Which provider and model a call goes to: the call's own `provider` wins over
// the project's choice for the capability (and a storyboard's per-scene
// provider reaches here that way); with neither there is nothing to call.
export function resolveProvider(settings: ProjectVideoSettings, kind: Capability, ask: ProviderAsk): ResolvedProvider {
  const chosen = settings[CAPABILITY_SETTING[kind]];
  const provider = ask.provider ?? chosen?.provider ?? null;
  if (!provider) {
    throw new MediaError(
      'no_provider',
      `No ${kind} provider is chosen for this project: pass --provider, or choose one in Project settings, Video.`,
    );
  }
  const driver = driverFor(provider);
  if (!driver || !driver.capabilities.includes(kind)) {
    throw new MediaError('no_provider', `${provider} cannot make a ${kind} on this server yet.`);
  }
  if (!driver.connected()) {
    throw new MediaError(
      'no_provider',
      `${PROVIDER_LABEL[provider]} is not connected: add its key in Settings, Integrations.`,
    );
  }
  const sameProvider = chosen?.provider === provider;
  // A project's music model is not a sound-effect model, so a sound effect
  // takes the provider's own default rather than the project's music choice.
  const model = ask.model ?? (sameProvider && !ask.soundEffect ? chosen?.model : null);
  const row = lookup(provider, kind, model, ask.resolution, ask.soundEffect ?? false);
  const voice = kind === 'voice' ? (ask.voice ?? (sameProvider ? (chosen?.voice_id ?? null) : null)) : null;
  return { driver, model: row, voice };
}
