import { useState } from 'react';
import { useOutletContext, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Clapperboard } from 'lucide-react';
import { CAPABILITY_SETTING, DEFAULT_MEDIA_BUDGET_USD } from '@friday/shared';
import {
  api,
  type Capability,
  type MediaChoice,
  type MediaModel,
  type MediaPriceUnit,
  type MediaProvidersResponse,
  type ProjectDetail,
  type ProjectVideoSettings,
} from '../../api';
import { Button, Field, Input, Select, Spinner } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';
import { useProjectAct } from './useProjectAct';

// The project's video settings (docs/video-plan.md, Sub-project 4): which
// provider and model makes each kind of media by default, the voice, and how much
// one run may spend. A storyboard can still name a provider for one scene, which
// wins over these. Saved as one object with its own button, like Verification.

const CAPABILITIES: { kind: Capability; label: string; hint: string }[] = [
  { kind: 'clip', label: 'Footage', hint: 'Generated b-roll clips.' },
  { kind: 'still', label: 'Stills', hint: 'Generated images.' },
  { kind: 'voice', label: 'Voice', hint: 'The narration.' },
  { kind: 'music', label: 'Music', hint: 'The music bed.' },
];

const UNIT: Record<MediaPriceUnit, string> = {
  second: 'per second',
  image: 'per image',
  kchar: 'per 1,000 characters',
  minute: 'per minute',
  song: 'per song',
  clip: 'per clip',
};

const money = (n: number) => `$${n.toFixed(2)}`;
const optionValue = (c: { provider: string; model: string }) => `${c.provider}::${c.model}`;

interface Option {
  value: string;
  label: string;
}

// One option per provider and model: a model priced by resolution shows its
// cheapest price, and a free one (Local, Dry run) shows no price at all.
function optionsFor(kind: Capability, data: MediaProvidersResponse, current: MediaChoice | null): Option[] {
  const connected = new Set(data.providers.filter(p => p.connected).map(p => p.id));
  const label = new Map(data.providers.map(p => [p.id, p.label]));
  const seen = new Map<string, MediaModel[]>();
  for (const m of data.models) {
    if (m.capability !== kind || m.sound_effect) continue;
    // A chosen model stays listed even if its provider was since disconnected.
    if (!connected.has(m.provider) && !(current && current.provider === m.provider && current.model === m.model))
      continue;
    const key = optionValue(m);
    seen.set(key, [...(seen.get(key) ?? []), m]);
  }
  return [...seen.entries()].map(([value, rows]) => {
    const first = rows[0];
    const cheapest = Math.min(...rows.map(r => r.price_usd));
    const price = cheapest > 0 ? ` (${money(cheapest)} ${UNIT[first.unit]})` : '';
    return { value, label: `${optionLabel(label.get(first.provider) ?? first.provider, first.label)}${price}` };
  });
}

// "<Provider> - <model>", without saying the provider twice when the model's own
// label already starts with it ("Dry run clip" under Dry run reads "Dry run - clip").
function optionLabel(provider: string, model: string): string {
  const own = model.trim();
  if (own.toLowerCase() === provider.toLowerCase()) return own;
  const rest = own.slice(provider.length).trim();
  const repeats = own.toLowerCase().startsWith(provider.toLowerCase() + ' ') && rest !== '';
  return `${provider} - ${repeats ? rest : own}`;
}

function choiceFrom(value: string, voice: string, kind: Capability): MediaChoice | null {
  if (!value) return null;
  const [provider, model] = value.split('::');
  const id = voice.trim();
  return {
    provider: provider as MediaChoice['provider'],
    model,
    ...(kind === 'voice' && id ? { voice_id: id } : {}),
  };
}

export default function VideoTab() {
  const { projectId } = useParams();
  const project = useOutletContext<ProjectDetail>();
  const act = useProjectAct();
  const isAdmin = project.project.role === 'admin';
  const { data } = useQuery<MediaProvidersResponse>({
    queryKey: ['media-providers'],
    queryFn: () => api.get('/api/media-providers'),
  });
  const saved = project.project.video ?? null;

  if (!data) {
    return (
      <Section id="video" icon={<Clapperboard size={15} className="text-accent" />} title="Video">
        <Spinner />
      </Section>
    );
  }
  // Remounts the form when the saved settings change underneath it.
  return (
    <VideoForm
      key={JSON.stringify(saved)}
      projectId={projectId!}
      saved={saved}
      data={data}
      isAdmin={isAdmin}
      act={act}
    />
  );
}

function VideoForm({
  projectId,
  saved,
  data,
  isAdmin,
  act,
}: {
  projectId: string;
  saved: ProjectVideoSettings | null;
  data: MediaProvidersResponse;
  isAdmin: boolean;
  act: (fn: () => Promise<unknown>, okMsg?: string) => Promise<void>;
}) {
  const choiceOf = (kind: Capability) => saved?.[CAPABILITY_SETTING[kind]] ?? null;
  const [picks, setPicks] = useState<Record<Capability, string>>(() => {
    const out = {} as Record<Capability, string>;
    for (const { kind } of CAPABILITIES) {
      const c = choiceOf(kind);
      out[kind] = c ? optionValue(c) : '';
    }
    return out;
  });
  const [voiceId, setVoiceId] = useState(saved?.voice?.voice_id ?? '');
  const [budget, setBudget] = useState(String(saved?.budget_usd ?? DEFAULT_MEDIA_BUDGET_USD));

  const budgetNumber = budget.trim() === '' ? NaN : Number(budget);
  const validBudget = Number.isFinite(budgetNumber) && budgetNumber >= 0 && budgetNumber <= 1000;
  const draft: ProjectVideoSettings = {
    footage: choiceFrom(picks.clip, voiceId, 'clip'),
    stills: choiceFrom(picks.still, voiceId, 'still'),
    voice: choiceFrom(picks.voice, voiceId, 'voice'),
    music: choiceFrom(picks.music, voiceId, 'music'),
    budget_usd: budgetNumber,
  };
  const before: ProjectVideoSettings = saved ?? {
    footage: null,
    stills: null,
    voice: null,
    music: null,
    budget_usd: DEFAULT_MEDIA_BUDGET_USD,
  };
  const dirty = JSON.stringify(draft) !== JSON.stringify(before);
  const connectedAny = data.providers.some(p => p.connected && p.id !== 'fake');

  return (
    <Section
      id="video"
      icon={<Clapperboard size={15} className="text-accent" />}
      title="Video"
      sub={
        connectedAny
          ? 'The provider and model a video run uses for each kind of media unless a scene names another. Choose Dry run to make a storyboard and a cut with no spend.'
          : 'No media provider is connected yet: add a key in Settings, Integrations, or choose Dry run to make a storyboard and a cut with no spend.'
      }
    >
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {CAPABILITIES.map(({ kind, label, hint }) => (
          <Field key={kind} label={label} hint={hint}>
            <Select
              className="w-full"
              aria-label={label}
              value={picks[kind]}
              disabled={!isAdmin}
              onChange={e => setPicks(p => ({ ...p, [kind]: e.target.value }))}
            >
              <option value="">Not chosen</option>
              {optionsFor(kind, data, choiceOf(kind)).map(o => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
        ))}
        <Field label="Default voice" hint="The vendor's voice id. Leave empty for the provider's own default.">
          <Input
            aria-label="Default voice"
            value={voiceId}
            onChange={e => setVoiceId(e.target.value)}
            disabled={!isAdmin || !picks.voice}
            placeholder="Voice id"
            spellCheck={false}
          />
        </Field>
        <Field
          label="Budget per run (USD)"
          hint={`The most one run may spend on media; a call that would go over asks a person first. Default $${DEFAULT_MEDIA_BUDGET_USD}.`}
        >
          <Input
            type="number"
            min={0}
            max={1000}
            step={0.5}
            aria-label="Budget per run"
            value={budget}
            onChange={e => setBudget(e.target.value)}
            disabled={!isAdmin}
            className="w-32"
          />
        </Field>
      </div>
      {isAdmin && (
        <div className="flex justify-end mt-3">
          <Button
            variant="primary"
            disabled={!dirty || !validBudget}
            onClick={() =>
              void act(() => api.patch(`/api/projects/${projectId}`, { video: draft }), 'Video settings saved')
            }
          >
            Save video settings
          </Button>
        </div>
      )}
    </Section>
  );
}
