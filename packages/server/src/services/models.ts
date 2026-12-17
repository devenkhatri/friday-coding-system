import { getSetting, setSetting, parseJson } from '../db.js';
import { asRecord, errorMessage, HttpError, str } from '../util.js';
import type { ModelEntry } from '@friday/shared';

// The fields read out of one entry in Anthropic's GET /v1/models response.
interface AnthropicModelListItem {
  id: string;
  display_name?: string;
}
interface AnthropicModelsResponse {
  data?: AnthropicModelListItem[];
}

// The Claude model registry. The workflow builder and chat pick from this list;
// values go verbatim to the CLI's --model flag, which accepts either an alias
// ("fable", "opus", "sonnet", "haiku" - always the latest of that family) or a
// full model id ("claude-opus-5").
//
// The list lives in settings so it can be edited in the UI, and can be synced
// straight from Anthropic's Models API (GET /v1/models) when an API key is
// configured - so a newly released model is one click away.

export const DEFAULT_MODELS: ModelEntry[] = [
  { value: 'sonnet', label: 'Sonnet (latest)' },
  { value: 'opus', label: 'Opus (latest)' },
  { value: 'haiku', label: 'Haiku (latest)' },
  { value: 'fable', label: 'Fable (latest)' },
  { value: 'claude-fable-5-1', label: 'Claude Fable 5.1' },
  { value: 'claude-fable-5', label: 'Claude Fable 5' },
  { value: 'claude-opus-5', label: 'Claude Opus 5' },
  { value: 'claude-opus-4-8', label: 'Claude Opus 4.8' },
  { value: 'claude-opus-4-7', label: 'Claude Opus 4.7' },
  { value: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
  { value: 'claude-sonnet-5', label: 'Claude Sonnet 5' },
  { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
  { value: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
];

// A CLI alias ("sonnet") rather than a pinned id ("claude-sonnet-5"). Aliases
// are a CLI feature; the Messages API only takes full ids.
export const isModelAlias = (value: string): boolean => !value.startsWith('claude-');

// What a model id or alias may look like before it is handed to the CLI or the API.
export const isValidModelId = (value: string): boolean => /^[a-z0-9][a-z0-9.:_-]{0,80}$/i.test(value);

export function getModels(): ModelEntry[] {
  const stored = parseJson<ModelEntry[] | null>(getSetting('models'), null);
  if (!Array.isArray(stored) || stored.length === 0) return DEFAULT_MODELS;
  return stored.filter(m => m && typeof m.value === 'string' && m.value.trim());
}

export function isKnownModel(value: string): boolean {
  return getModels().some(m => m.value === value);
}

export function saveModels(list: unknown): ModelEntry[] {
  if (!Array.isArray(list) || list.length === 0) throw new HttpError(400, 'the model list cannot be empty');
  if (list.length > 50) throw new HttpError(400, 'that is too many models');
  const clean: ModelEntry[] = [];
  for (const item of list) {
    const raw = asRecord(item);
    const value = str(raw.value).trim();
    const label = (str(raw.label) || value).trim() || value;
    if (!isValidModelId(value)) throw new HttpError(400, `"${value}" is not a valid model id or alias`);
    if (clean.some(m => m.value === value)) continue;
    clean.push({ value, label: label.slice(0, 60) });
  }
  setSetting('models', JSON.stringify(clean));
  return clean;
}

export function resetModels(): ModelEntry[] {
  setSetting('models', JSON.stringify(DEFAULT_MODELS));
  return DEFAULT_MODELS;
}

// Folds in whatever DEFAULT_MODELS gained since this instance's list was last
// saved - e.g. a new Claude release this Friday build shipped support for -
// without touching entries a person added or removed, unlike Reset to
// defaults, which throws the whole list away. Anthropic does not document an
// unauthenticated Models endpoint, so rather than scrape a public page (fragile,
// liable to break silently), this reads the registry already baked into the
// running server: it is exactly as current as the Friday install itself, needs
// no key, and never makes a network call.
export function refreshDefaultModels(): ModelEntry[] {
  const current = getModels();
  const known = new Set(current.map(m => m.value));
  const added = DEFAULT_MODELS.filter(m => !known.has(m.value));
  if (!added.length) return current;
  return saveModels([...current, ...added]);
}

// Pull the live model list from Anthropic. Keeps the alias entries (they are a
// CLI concept, not an API one) and replaces the pinned-id entries with what the
// API reports, newest first.
export async function syncFromAnthropic(): Promise<ModelEntry[]> {
  const key = getSetting('anthropic_api_key');
  if (!key)
    throw new HttpError(
      400,
      "add an Anthropic API key in Settings > Models first; without one Friday cannot query the Models API (agents themselves keep using this machine's claude login)",
    );
  let res: Response;
  try {
    res = await fetch('https://api.anthropic.com/v1/models?limit=100', {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    throw new HttpError(502, `could not reach the Anthropic API: ${errorMessage(err)}`);
  }
  if (res.status === 401) throw new HttpError(400, 'the Anthropic API rejected the key (401); check Settings > Models');
  if (!res.ok) throw new HttpError(502, `Anthropic Models API returned ${res.status}`);
  const data = (await res.json()) as AnthropicModelsResponse;
  const fetched: ModelEntry[] = (Array.isArray(data.data) ? data.data : [])
    .filter(m => typeof m.id === 'string')
    .map(m => ({ value: m.id, label: String(m.display_name ?? m.id).slice(0, 60) }));
  if (!fetched.length) throw new HttpError(502, 'the Models API returned no models');
  const aliases = getModels().filter(m => isModelAlias(m.value));
  return saveModels([...aliases, ...fetched]);
}
