import type {
  Capability,
  MediaModel,
  MediaProviderStatus,
  MediaProviderTestResult,
  MediaSettingKey,
  MediaUrlProbe,
  ProviderId,
} from '@friday/shared';
import { getSetting } from '../../db.js';
import { errorMessage } from '../../util.js';
import { driverFor } from './drivers/index.js';
import { REGISTRY } from './registry.js';
import { PROVIDER_LABEL, scrubKeys } from './settings.js';

// The Settings side of the providers (docs/video-plan.md, Sub-project 4, "Keys
// and settings"): which provider needs which settings, whether it is set up,
// and the Test button. Keys are read here only to say whether they are set;
// nothing in this module returns one.

interface ProviderMeta {
  label: string;
  // What the provider is for, used until its driver registers and can say.
  capabilities: Capability[];
  fields: MediaSettingKey[];
}

const PROVIDERS: Record<ProviderId, ProviderMeta> = {
  google: { label: PROVIDER_LABEL.google, capabilities: ['clip', 'music'], fields: ['gemini_api_key'] },
  elevenlabs: { label: PROVIDER_LABEL.elevenlabs, capabilities: ['voice', 'music'], fields: ['elevenlabs_api_key'] },
  runway: { label: PROVIDER_LABEL.runway, capabilities: ['clip'], fields: ['runway_api_key'] },
  kling: { label: PROVIDER_LABEL.kling, capabilities: ['clip'], fields: ['kling_access_key', 'kling_secret_key'] },
  openai: { label: PROVIDER_LABEL.openai, capabilities: ['still'], fields: ['openai_api_key'] },
  local: {
    label: PROVIDER_LABEL.local,
    capabilities: ['clip', 'still', 'voice'],
    fields: ['comfyui_url', 'local_speech_url'],
  },
  fake: { label: PROVIDER_LABEL.fake, capabilities: ['clip', 'still', 'voice', 'music'], fields: [] },
};

const has = (key: MediaSettingKey): boolean => !!getSetting(key)?.trim();

export function providerStatus(id: ProviderId): MediaProviderStatus {
  const meta = PROVIDERS[id];
  const driver = driverFor(id);
  // Local is usable with either URL: ComfyUI for clips and stills, the speech
  // server for voice. Every other provider needs every one of its fields.
  const configured = id === 'local' ? meta.fields.some(has) : meta.fields.every(has);
  return {
    id,
    label: meta.label,
    capabilities: [...(driver?.capabilities ?? meta.capabilities)],
    fields: meta.fields,
    configured,
    available: !!driver,
    connected: !!driver && driver.connected(),
  };
}

export function providerStatuses(): MediaProviderStatus[] {
  return (Object.keys(PROVIDERS) as ProviderId[]).map(providerStatus);
}

// Every priced row, for the Video tab's model selects.
export const pricedModels = (): MediaModel[] => [...REGISTRY];

// Whether a URL answers at all: any HTTP response, even an error page, means
// something is listening; a refused connection or a timeout means nothing is.
async function probe(key: MediaUrlProbe['key']): Promise<MediaUrlProbe> {
  const url = getSetting(key)?.trim();
  if (!url) return { key, ok: false, message: 'Not set.' };
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return { key, ok: true, message: `Answered (HTTP ${res.status}).` };
  } catch (err) {
    return { key, ok: false, message: `No answer: ${scrubKeys(errorMessage(err))}` };
  }
}

// The Test button: the driver's own test() where this server has one, and for
// Local also whether each URL answers. A provider with no driver yet says so
// rather than failing.
export async function testProvider(id: ProviderId): Promise<MediaProviderTestResult> {
  const driver = driverFor(id);
  const urls = id === 'local' ? await Promise.all([probe('comfyui_url'), probe('local_speech_url')]) : undefined;
  const extra = urls ? { urls } : {};
  if (!driver) {
    return {
      ok: false,
      available: false,
      message: `${PROVIDERS[id].label} is not available yet: this version of Friday has no driver for it.`,
      ...extra,
    };
  }
  try {
    const result = await driver.test();
    return { ok: result.ok, available: true, message: scrubKeys(result.message), ...extra };
  } catch (err) {
    return { ok: false, available: true, message: scrubKeys(errorMessage(err)), ...extra };
  }
}
