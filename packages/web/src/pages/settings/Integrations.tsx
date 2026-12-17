import { Github, KeyRound, Store } from 'lucide-react';
import { Field, Input } from '../../ui';
import { Section, UnsavedBar } from '../../components/settings/SettingsShell';
import { useSettingsTab } from './draft';
import MediaProviders from './MediaProviders';

// The outside services this instance can be wired to. All of them are
// credentials on the settings record, so the whole tab saves as one.
export default function Integrations() {
  const draft = useSettingsTab();
  const v = draft.values;

  return (
    <>
      <Section
        icon={<Store size={15} className="text-accent" />}
        title="Marketplace"
        sub="Base URL of a community workflow registry (raw content), e.g. https://raw.githubusercontent.com/you/friday-workflows/main"
      >
        <Field label="Registry URL">
          <Input
            value={v.marketplace_url ?? ''}
            onChange={draft.set('marketplace_url')}
            placeholder="https://raw.githubusercontent.com/<owner>/friday-workflows/main"
          />
        </Field>
      </Section>

      <Section
        icon={<KeyRound size={15} className="text-accent" />}
        title="Google sign-in"
        sub={`Optional. Create an OAuth client in Google Cloud Console with redirect URI ${location.origin}/api/auth/google/callback, then paste the credentials. The Google button appears on the login page automatically.`}
      >
        <div className="grid grid-cols-1 gap-3">
          <Field label="Client ID">
            <Input value={v.google_client_id ?? ''} onChange={draft.set('google_client_id')} />
          </Field>
          <Field label="Client secret">
            <Input type="password" value={v.google_client_secret ?? ''} onChange={draft.set('google_client_secret')} />
          </Field>
        </div>
      </Section>

      <Section
        icon={<Github size={15} className="text-accent" />}
        title="GitHub"
        sub={`Optional. Register an OAuth App at github.com/settings/developers with callback URL ${location.origin}/api/github/callback, then paste the credentials. Each project then connects its own GitHub account, and each member connects their own, from that project's settings.`}
      >
        <div className="grid grid-cols-1 gap-3">
          <Field label="Client ID">
            <Input value={v.github_client_id ?? ''} onChange={draft.set('github_client_id')} />
          </Field>
          <Field label="Client secret">
            <Input type="password" value={v.github_client_secret ?? ''} onChange={draft.set('github_client_secret')} />
          </Field>
        </div>
      </Section>

      <MediaProviders draft={draft} />

      <UnsavedBar
        dirty={draft.dirty}
        saving={draft.saving}
        onSave={() => void draft.save()}
        onDiscard={draft.discard}
      />
    </>
  );
}
