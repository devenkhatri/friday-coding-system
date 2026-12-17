import {
  CAPABILITY_SETTING,
  type Capability,
  type MediaChoice,
  type MediaModel,
  type MediaPriceUnit,
  type ProjectVideoSettings,
  type ProviderId,
} from '@friday/shared';
import { runSpend } from '../media/budget.js';
import { driverFor } from '../media/drivers/index.js';
import { REGISTRY, estimate } from '../media/registry.js';
import { projectVideoSettings } from '../media/settings.js';
import type { RunRow } from './state.js';

// The "Providers" section of a video run's prompt (docs/video-plan.md,
// Sub-project 4, "The prompt block"): what can be generated, at what price, how
// much of the run's media budget is left, how to call the shim and what each
// error code means. Built from the registry and the connected drivers, so it
// says "nothing can be generated" plainly when no provider is connected and the
// stages then cut from the kit alone. The Fake provider is offered only when
// the project chose it (the Dry run choice).

const CAPABILITIES: readonly Capability[] = ['clip', 'still', 'voice', 'music'];
const NOUN: Record<Capability, string> = { clip: 'Clips', still: 'Stills', voice: 'Voice', music: 'Music' };
const UNIT: Record<MediaPriceUnit, string> = {
  second: 'per second',
  minute: 'per minute',
  kchar: 'per 1,000 characters',
  image: 'per image',
  song: 'per song',
  clip: 'per clip',
};

export const NO_PROVIDERS = [
  '## Providers',
  'No media provider is connected, so nothing can be generated and friday-media would fail with no_provider:',
  'every scene comes from the brand kit, a recorded product flow, or the composition alone. The storyboard',
  'overview says "Generated: none". Do not ask a person to connect one; produce the cut from what you have.',
].join('\n');

export function money(n: number): string {
  if (n === 0) return '$0';
  // Two decimals, and up to four for a price like $0.1764 a second.
  return `$${n.toFixed(4).replace(/(\.\d\d)(\d*?)0*$/, '$1$2')}`;
}

// The registry rows a capability offers on the connected providers, the
// project's chosen provider first. Fake shows only as the project's choice.
function offered(capability: Capability, settings: ProjectVideoSettings, connected: Set<ProviderId>): MediaModel[] {
  const chosen = settings[CAPABILITY_SETTING[capability]]?.provider;
  const rows = REGISTRY.filter(
    m =>
      m.capability === capability &&
      !m.sound_effect &&
      connected.has(m.provider) &&
      (m.provider !== 'fake' || chosen === 'fake') &&
      driverFor(m.provider)?.capabilities.includes(capability),
  );
  return rows.sort((a, b) => Number(b.provider === chosen) - Number(a.provider === chosen));
}

function isDefault(g: MediaModel, i: number, chosen: MediaChoice | null): boolean {
  return chosen ? g.provider === chosen.provider && g.model === chosen.model : i === 0;
}

function capabilityLines(rows: MediaModel[], chosen: MediaChoice | null): string[] {
  const groups = new Map<string, MediaModel[]>();
  for (const r of rows) groups.set(`${r.provider}/${r.model}`, [...(groups.get(`${r.provider}/${r.model}`) ?? []), r]);
  return [...groups.values()].map((g, i) => {
    const prices = g.map(r => `${r.resolution ? `${r.resolution} ` : ''}${money(r.price_usd)}`).join(', ');
    const tag = isDefault(g[0], i, chosen) ? ' [project default]' : '';
    return `  - ${g[0].provider} ${g[0].model} (${g[0].label}): ${prices} ${UNIT[g[0].unit]}${tag}`;
  });
}

// What a typical call costs at a model's first row, through the same estimate()
// a real call is budgeted with: a 5 second clip, a still, 1,000 characters of
// narration, a 60 second music bed.
export function exampleCost(capability: Capability, row: MediaModel): { label: string; usd: number } {
  switch (capability) {
    case 'clip':
      return {
        label: 'a 5 s clip',
        usd: estimate(row, {
          kind: 'clip',
          req: { prompt: '', seconds: 5, aspect: '16:9', resolution: null, image: null },
        }),
      };
    case 'still':
      return { label: 'a still', usd: estimate(row, { kind: 'still', req: { prompt: '', aspect: '16:9' } }) };
    case 'voice':
      return {
        label: '1,000 characters of voice',
        usd: estimate(row, { kind: 'voice', req: { text: 'x'.repeat(1000), voice: null } }),
      };
    case 'music':
      return {
        label: 'a 60 s music bed',
        usd: estimate(row, { kind: 'music', req: { prompt: '', seconds: 60, sound_effect: false } }),
      };
  }
}

const SHIM = [
  'Call friday-media (already on PATH) for each generated file, with --out under public/gen and --scene <id>:',
  '  friday-media clip  --prompt <text> --seconds <n> [--aspect 16:9|9:16|1:1] [--resolution <r>] [--image <path>] --out public/gen/<scene>.mp4',
  '  friday-media still --prompt <text> [--aspect 16:9|9:16|1:1] --out public/gen/<scene>.png',
  '  friday-media voice --text <text> | --text-file <path> [--voice <id>] --out public/gen/<scene>.mp3',
  '  friday-media music --prompt <text> --seconds <n> [--sfx] --out public/gen/music.mp3',
  'Any call also takes --provider <id> and --model <id> to override the project default. It blocks until the file',
  'exists and prints one JSON line {"job_id","file","provider","model","cost_usd","seconds","cached"}; use "file",',
  'because its extension can differ from --out. On failure it prints {"error","code"} and exits 1.',
].join('\n');

const ERRORS = [
  'When it fails, act on the code:',
  '  - over_budget: do not retry and do not switch to a cheaper provider on your own. Ask a FRIDAY_QUESTION naming the scene and what it would cost (its estimate from the prices above), with options to spend more or to make that scene from a kit asset, a recording or a composition scene; a person decides whether to raise the budget.',
  '  - vendor_refused (the safety filter): rephrase the prompt once, plainer and without the flagged subject. If it is refused again, fall back to a kit asset or a composition scene for that scene.',
  '  - vendor_timeout: try once more, then fall back the same way.',
  '  - no_provider: nothing is connected for that capability; use the kit, a recording or the composition.',
  '  - bad_request: read the message, fix the flags, call again.',
].join('\n');

export function providersBlock(run: Pick<RunRow, 'id' | 'project_id'>): string {
  const settings = projectVideoSettings(run.project_id);
  const connected = new Set<ProviderId>();
  for (const m of REGISTRY) if (driverFor(m.provider)?.connected()) connected.add(m.provider);
  const lines: string[] = [];
  const examples: string[] = [];
  const missing: string[] = [];
  for (const cap of CAPABILITIES) {
    const rows = offered(cap, settings, connected);
    if (!rows.length) {
      missing.push(NOUN[cap].toLowerCase());
      continue;
    }
    const chosen = settings[CAPABILITY_SETTING[cap]];
    lines.push(`- ${NOUN[cap]}:`, ...capabilityLines(rows, chosen));
    const ex = exampleCost(
      cap,
      rows.find(r => chosen && r.provider === chosen.provider && r.model === chosen.model) ?? rows[0],
    );
    examples.push(`${ex.label} ${money(ex.usd)}`);
  }
  if (!lines.length) return NO_PROVIDERS;
  const spent = runSpend(run.id);
  const dry = CAPABILITIES.some(c => settings[CAPABILITY_SETTING[c]]?.provider === 'fake');
  return [
    '## Providers',
    'These media providers are connected. Generate only what a scene needs; anything else comes from the kit, a recording or the composition.',
    ...lines,
    missing.length ? `Not available: ${missing.join(', ')} - source those from the kit or the composition.` : '',
    dry ? 'Dry run is selected: results are free placeholders, so say so in the storyboard overview.' : '',
    `Media budget for this run: ${money(settings.budget_usd)}; already spent: ${money(spent)}; left: ${money(Math.max(0, settings.budget_usd - spent))}. friday-media refuses a call that would go over it.`,
    `Typical costs at the defaults: ${examples.join(', ')}. Estimate the storyboard's Generated cost as clip seconds, still count, voice characters and music minutes at these prices, and keep it inside the budget left.`,
    SHIM,
    ERRORS,
  ]
    .filter(Boolean)
    .join('\n');
}
