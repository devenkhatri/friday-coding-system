import { useState, type ComponentType } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import { SettingsShell } from '../../components/settings/SettingsShell';
import { DirtyProvider, useIsInstanceAdmin } from './draft';
import { SETTINGS_TABS, defaultSettingsTab } from './tabs';
import Health from './Health';
import People from './People';
import Agents from './Agents';
import Usage from './Usage';
import Integrations from './Integrations';
import Access from './Access';
import Personal from './Personal';

// The system settings page: a rail of tabs that are real routes, one tab's
// content at a time, and one place that decides where /settings lands. A member
// only has Personal, so an admin tab typed by hand sends them there rather than
// showing an empty page or an unauthorised request.

const PANELS: Record<string, ComponentType> = {
  health: Health,
  people: People,
  agents: Agents,
  usage: Usage,
  integrations: Integrations,
  access: Access,
  personal: Personal,
};

export default function SystemSettings() {
  const isAdmin = useIsInstanceAdmin();
  const { tab } = useParams<{ tab: string }>();
  // The tab showing right now reports whether it holds unsaved fields; the shell
  // is what guards leaving, so the flag has to live above both.
  const [dirty, setDirty] = useState(false);

  const visible = SETTINGS_TABS.filter(t => isAdmin || !t.admin);
  const active = visible.find(t => t.id === tab);
  if (!active) return <Navigate to={`/settings/${defaultSettingsTab(isAdmin)}`} replace />;
  const Panel = PANELS[active.id];

  const tabs = visible.map(t => {
    const Icon = t.Icon;
    return { id: t.id, label: t.label, icon: <Icon size={14} /> };
  });

  return (
    <DirtyProvider value={setDirty}>
      <SettingsShell title="Settings" tabs={tabs} basePath="/settings" dirty={dirty}>
        <Panel />
      </SettingsShell>
    </DirtyProvider>
  );
}
