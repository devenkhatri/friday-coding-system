import { Globe } from 'lucide-react';
import { Select } from '../../ui';
import { Section, UnsavedBar } from '../../components/settings/SettingsShell';
import Tunnel from './Tunnel';
import { useSettingsTab } from './draft';

// Who can reach this Friday: the address it binds to on this network, and the
// temporary public URL a tunnel gives it. The bind address is read once at boot,
// so the field says so beside itself rather than in a toast that disappears.
export default function Access() {
  const draft = useSettingsTab();

  return (
    <>
      <Section
        icon={<Globe size={15} className="text-accent" />}
        title="Network"
        sub="By default Friday binds to localhost only. Enable LAN access to let teammates on your network sign in."
      >
        <div className="flex items-center gap-3 flex-wrap">
          <Select value={draft.values.lan_enabled ?? ''} aria-label="LAN access" onChange={draft.set('lan_enabled')}>
            <option value="">localhost only (default)</option>
            <option value="true">expose on LAN (0.0.0.0)</option>
          </Select>
          <span className="text-[12px] text-faint">Applies after restart.</span>
        </div>
      </Section>

      <Tunnel />

      <UnsavedBar
        dirty={draft.dirty}
        saving={draft.saving}
        note="LAN changes apply after restart"
        onSave={() => void draft.save()}
        onDiscard={draft.discard}
      />
    </>
  );
}
