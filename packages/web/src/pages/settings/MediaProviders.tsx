import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Clapperboard, Loader2 } from 'lucide-react';
import { api, type MediaProviderStatus, type MediaProviderTestResult, type MediaProvidersResponse } from '../../api';
import { Badge, Button, Field, Input, Spinner, toastError } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';
import type { useSettingsTab } from './draft';

// Settings > Integrations > Media providers (docs/video-plan.md, Sub-project 4):
// one row per provider that makes clips, stills, voice or music for a video, with
// the keys it needs, a Test button, and a status line. Keys are typed into the
// same draft as the rest of the tab and saved with its unsaved bar; Test asks the
// server about what is saved, so it waits while there is something unsaved.

const FIELD_LABEL: Record<string, string> = {
  gemini_api_key: 'API key',
  openai_api_key: 'API key',
  elevenlabs_api_key: 'API key',
  runway_api_key: 'API key',
  kling_access_key: 'Access key',
  kling_secret_key: 'Secret key',
  comfyui_url: 'ComfyUI URL',
  local_speech_url: 'Speech URL',
};

const FIELD_PLACEHOLDER: Record<string, string> = {
  comfyui_url: 'http://127.0.0.1:8188',
  local_speech_url: 'http://127.0.0.1:8880',
};

const PROVIDER_NOTE: Record<string, string> = {
  google:
    'Veo (clips) and Lyria (music) have no free tier and are billed per use. Some Google image and speech models have limited free access.',
  kling: "Unverified against Kling's live API - press Test before relying on it.",
  local: 'Free, on this machine: ComfyUI for clips and stills, and a Kokoro-FastAPI server for voice.',
};

const CAPABILITY_WORD: Record<string, string> = { clip: 'clips', still: 'stills', voice: 'voice', music: 'music' };

type Draft = ReturnType<typeof useSettingsTab>;

function StatusLine({ status, result }: { status: MediaProviderStatus; result: MediaProviderTestResult | undefined }) {
  if (result) {
    const tone = result.ok ? 'text-ok' : result.available ? 'text-danger' : 'text-muted';
    return (
      <div className="mt-2 space-y-0.5" data-testid={`media-status-${status.id}`}>
        <div className={`text-[12.5px] ${tone}`}>{result.message}</div>
        {result.urls?.map(u => (
          <div key={u.key} className={`text-[12px] ${u.ok ? 'text-ok' : 'text-faint'}`}>
            {FIELD_LABEL[u.key]}: {u.message}
          </div>
        ))}
      </div>
    );
  }
  const line = status.configured
    ? 'Saved. Press Test to check it.'
    : status.id === 'local'
      ? 'No URL set.'
      : 'No key set.';
  return (
    <div className="mt-2 text-[12.5px] text-faint" data-testid={`media-status-${status.id}`}>
      {line}
    </div>
  );
}

function ProviderRow({ status, draft }: { status: MediaProviderStatus; draft: Draft }) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<MediaProviderTestResult>();
  // "connected" is a claim about reachability, so only a Test that answered makes it;
  // settings that are filled in but untested, or whose last Test failed, are only
  // "configured". The Test line under the row carries the detail.
  const reachable = !!result?.ok;
  const capabilities = status.capabilities.map(c => CAPABILITY_WORD[c] ?? c).join(', ');
  const note = PROVIDER_NOTE[status.id];

  const test = async () => {
    setTesting(true);
    try {
      setResult(await api.post<MediaProviderTestResult>(`/api/media-providers/${status.id}/test`));
    } catch (err) {
      toastError(err);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="bg-panel2 border border-bord rounded-lg px-3.5 py-3" data-testid={`media-provider-${status.id}`}>
      <div className="flex items-center gap-2.5 flex-wrap">
        <span className="text-[13px] font-medium text-ink-strong">{status.label}</span>
        <span className="text-[12px] text-faint">{capabilities}</span>
        <span className="flex-1" />
        {status.connected && (
          <Badge color={reachable ? 'var(--green)' : 'var(--faint)'} soft>
            {reachable ? 'connected' : 'configured'}
          </Badge>
        )}
        <Button
          size="sm"
          disabled={testing || draft.dirty}
          title={draft.dirty ? 'Save your changes first: Test checks what is saved.' : undefined}
          aria-label={`Test ${status.label}`}
          onClick={() => void test()}
        >
          {testing && <Loader2 size={12} className="animate-spin" />} Test
        </Button>
      </div>
      {note && <p className="text-[12px] text-faint mt-1.5">{note}</p>}
      <div className={`grid gap-3 mt-3 grid-cols-1 ${status.fields.length > 1 ? 'md:grid-cols-2' : ''}`}>
        {status.fields.map(key => {
          const isUrl = key.endsWith('_url');
          return (
            <Field key={key} label={FIELD_LABEL[key] ?? key}>
              <Input
                type={isUrl ? 'text' : 'password'}
                autoComplete="off"
                aria-label={`${status.label} ${FIELD_LABEL[key] ?? key}`}
                value={draft.values[key] ?? ''}
                onChange={draft.set(key)}
                placeholder={FIELD_PLACEHOLDER[key]}
              />
            </Field>
          );
        })}
      </div>
      <StatusLine status={status} result={result} />
    </div>
  );
}

export default function MediaProviders({ draft }: { draft: Draft }) {
  const { data } = useQuery<MediaProvidersResponse>({
    queryKey: ['media-providers'],
    queryFn: () => api.get('/api/media-providers'),
  });
  const providers = data?.providers.filter(p => p.fields.length > 0);

  return (
    <Section
      id="media-providers"
      icon={<Clapperboard size={15} className="text-accent" />}
      title="Media providers"
      sub="Optional. What a video run can generate clips, stills, voice and music with. Each project chooses its own in Project settings, Video."
    >
      {!providers ? (
        <Spinner />
      ) : (
        <div className="space-y-3">
          {providers.map(p => (
            <ProviderRow key={p.id} status={p} draft={draft} />
          ))}
        </div>
      )}
    </Section>
  );
}
