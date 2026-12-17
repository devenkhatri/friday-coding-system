import { Clapperboard, Database, FolderGit2, GitBranch, Play, Plug, UsersRound, type LucideIcon } from 'lucide-react';

// The tab table for the project settings page. Icons are components rather
// than elements so this stays a plain module the rail and the tests can read
// without pulling JSX into a non-component file.
export interface ProjectSettingsTabDef {
  id: string;
  label: string;
  Icon: LucideIcon;
  // Export/import and the danger zone were hidden from a non-admin member
  // in the single-page layout; kept true to that, the tab itself is hidden
  // rather than showing a panel with nothing on it.
  admin: boolean;
}

export const PROJECT_SETTINGS_TABS: ProjectSettingsTabDef[] = [
  { id: 'general', label: 'General', Icon: FolderGit2, admin: false },
  { id: 'runs', label: 'Runs', Icon: Play, admin: false },
  { id: 'repositories', label: 'Repositories', Icon: GitBranch, admin: false },
  { id: 'video', label: 'Video', Icon: Clapperboard, admin: false },
  { id: 'tools', label: 'Tools', Icon: Plug, admin: false },
  { id: 'people', label: 'People', Icon: UsersRound, admin: false },
  { id: 'data', label: 'Data', Icon: Database, admin: true },
];
