import { useEffect, useState } from 'react';
import { Cpu, RefreshCw } from 'lucide-react';
import { Button, Field, Input, toastError, useToast } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';

// Only inside the desktop app: its version, the update check, and the token a
// private repository's releases need. The token never leaves this machine
// except to GitHub.
export default function Desktop() {
  const toast = useToast();
  const [version, setVersion] = useState('');
  const [hasToken, setHasToken] = useState(false);
  const [token, setToken] = useState('');

  useEffect(() => {
    window.friday
      ?.version()
      .then(setVersion)
      .catch(() => {});
    window.friday
      ?.getPrefs()
      .then(p => setHasToken(!!p.updateToken))
      .catch(() => {});
  }, []);

  const save = async () => {
    try {
      await window.friday!.setPrefs({ updateToken: token.trim() });
      setHasToken(!!token.trim());
      setToken('');
      toast(token.trim() ? 'Update token saved' : 'Update token removed');
    } catch (err) {
      toastError(err);
    }
  };

  return (
    <Section
      icon={<Cpu size={15} className="text-accent" />}
      title="Desktop app"
      sub={`Friday ${version || ''} installed on this machine. Updates come from the private repository's GitHub releases; the release notes show in a dialog and install on one click.`}
    >
      <div className="flex flex-wrap items-end gap-2">
        <Field
          label={hasToken ? 'Update access token (saved)' : 'Update access token'}
          hint="A fine-grained GitHub token for jwalkoshti21/friday with read-only Contents permission. Leave blank and save to remove."
        >
          <Input
            value={token}
            onChange={e => setToken(e.target.value)}
            placeholder={hasToken ? '••••••••' : 'github_pat_...'}
            type="password"
            className="w-72"
          />
        </Field>
        <Button onClick={() => void save()} disabled={!token.trim() && !hasToken}>
          Save token
        </Button>
        <Button variant="primary" onClick={() => void window.friday!.checkForUpdates()}>
          <RefreshCw size={13} /> Check for updates
        </Button>
      </div>
    </Section>
  );
}
