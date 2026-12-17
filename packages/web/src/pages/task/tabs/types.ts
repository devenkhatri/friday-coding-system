import type { ProjectDetail, ProposedFollowUp, TaskDep, TaskDetail, WorkflowTarget } from '../../../api';

// The contract between the task dialog's shell and its tabs
// (docs/task-tabs-plan.md, "Contract"). The shell owns the tab state and the
// URL; a tab takes these props and nothing else, so the tabs and the shell can
// be built side by side.

export type TabId = 'chat' | 'spec' | 'plan' | 'runs' | 'map' | 'evidence' | 'activity';

export const TAB_IDS: readonly TabId[] = ['chat', 'spec', 'plan', 'runs', 'map', 'evidence', 'activity'];

export const TAB_LABELS: Record<TabId, string> = {
  chat: 'Chat',
  spec: 'Spec',
  plan: 'Plan',
  runs: 'Runs',
  map: 'Map',
  evidence: 'Evidence',
  activity: 'Activity',
};

// A video task calls the plan its Storyboard and the evidence its Cuts; every
// other label, and the Map, reads the same as on a code task.
const VIDEO_TAB_LABELS: Partial<Record<TabId, string>> = { plan: 'Storyboard', evidence: 'Cuts' };

export function tabLabel(tab: TabId, target: WorkflowTarget = 'code'): string {
  return (target === 'video' ? VIDEO_TAB_LABELS[tab] : undefined) ?? TAB_LABELS[tab];
}

export interface TabProps {
  data: TaskDetail;
  project: ProjectDetail;
  patch: (body: Record<string, unknown>) => Promise<void>;
  start: () => Promise<void>;
  starting: boolean;
  finish: (action: 'approve' | 'reopen') => Promise<void>;
  onOpenTask: (id: number) => void;
  onNewSubtask: () => void;
  // Task #140: opens the New Task dialog pre-filled with the follow-up a
  // finished run's report recommended, as a task of its own rather than a
  // subtask of this one.
  onFollowUp: (proposal: ProposedFollowUp) => void;
  depsByTask?: Record<string, TaskDep[]>;
  // Switch to another tab, optionally landing on an anchor inside it.
  goTo: (tab: TabId, anchor?: string) => void;
  // The anchor this tab was asked to land on, or null. A tab scrolls to the
  // element carrying data-anchor={anchor} once after it renders.
  anchor: string | null;
}

// Anchor strings, one shape per thing a link can point at.
export const anchors = {
  run: (runId: number) => `run:${runId}`,
  stage: (runId: number, index: number) => `stage:${runId}:${index}`,
  plan: (versionId: number) => `plan:${versionId}`,
  evidence: (setId: number) => `evidence:${setId}`,
};
