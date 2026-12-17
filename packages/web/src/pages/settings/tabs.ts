import { Cpu, Gauge, Globe, Plug, Stethoscope, UserRound, UsersRound, type LucideIcon } from 'lucide-react';

// The tab table for the system settings page. Icons are components rather than
// elements so this stays a plain module the rail, the redirects, and the tests
// can all read without pulling JSX into a non-component file.
export interface SettingsTabDef {
  id: string;
  label: string;
  Icon: LucideIcon;
  // Instance-wide settings: hidden from a member, who only has Personal.
  admin: boolean;
}

export const SETTINGS_TABS: SettingsTabDef[] = [
  { id: 'health', label: 'Health', Icon: Stethoscope, admin: true },
  { id: 'people', label: 'People', Icon: UsersRound, admin: true },
  { id: 'agents', label: 'Agents', Icon: Cpu, admin: true },
  { id: 'usage', label: 'Usage', Icon: Gauge, admin: true },
  { id: 'integrations', label: 'Integrations', Icon: Plug, admin: true },
  { id: 'access', label: 'Access', Icon: Globe, admin: true },
  { id: 'personal', label: 'Personal', Icon: UserRound, admin: false },
];

// Where /settings lands, and where a member who typed an admin tab is sent.
export const defaultSettingsTab = (isAdmin: boolean) => (isAdmin ? 'health' : 'personal');
