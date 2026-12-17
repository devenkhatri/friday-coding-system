import { type ComponentType } from 'react';
import { Navigate, useOutletContext, useParams } from 'react-router-dom';
import { type ProjectDetail } from '../../api';
import { SettingsShell } from '../../components/settings/SettingsShell';
import { PROJECT_SETTINGS_TABS } from './tabs';
import GeneralTab from './GeneralTab';
import RunsTab from './RunsTab';
import ToolsTab from './ToolsTab';
import VideoTab from './VideoTab';
import RepositoriesTab from './RepositoriesTab';
import PeopleTab from './PeopleTab';
import DataTab from './DataTab';

// One project's settings, tabbed. Every tab keeps exactly the section(s) it
// always had in the single 1370-line page this replaced, saving the same way
// it always did: most fields patch themselves on change or behind their own
// button, so no tab here holds a draft or an unsaved bar.

const PANELS: Record<string, ComponentType> = {
  general: GeneralTab,
  runs: RunsTab,
  repositories: RepositoriesTab,
  video: VideoTab,
  tools: ToolsTab,
  people: PeopleTab,
  data: DataTab,
};

export default function ProjectSettings() {
  const { projectId, tab } = useParams<{ projectId: string; tab: string }>();
  const project = useOutletContext<ProjectDetail>();
  const isAdmin = project.project.role === 'admin';

  const visible = PROJECT_SETTINGS_TABS.filter(t => isAdmin || !t.admin);
  const active = visible.find(t => t.id === tab);
  // A stale link, a hand-typed tab that no longer exists, or a member
  // reaching an admin-only tab by URL lands on General instead of an empty page.
  if (!active) return <Navigate to={`/projects/${projectId}/settings/general`} replace />;
  const Panel = PANELS[active.id];

  const tabs = visible.map(t => {
    const Icon = t.Icon;
    return { id: t.id, label: t.label, icon: <Icon size={14} /> };
  });

  return (
    <SettingsShell title="Project settings" tabs={tabs} basePath={`/projects/${projectId}/settings`} dirty={false}>
      <Panel />
    </SettingsShell>
  );
}
