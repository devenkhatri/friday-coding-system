import { useState } from 'react';
import type { AiDraft, EffortLevel, ProjectDetail, TaskDraft } from '../../../api';
import { useDraft, useStickyValue, writeDraft } from '../../../hooks';
import { newBucket } from '../../../components/Attachments';

// Every field the new-task dialog holds, in one hook, so the three states on top of
// it (Ask, Drafting, Review) only decide what to show and which button to offer.

// The workflow a ticket nobody has touched gets: the project's own default, falling
// back to the first one it has. Looked up in the list rather than trusted blind, so a
// default pointing at a deleted workflow does not select something that is not there.
export function defaultWorkflowId(project: ProjectDetail): number | undefined {
  const offered = offeredWorkflows(project);
  return offered.find(w => w.id === project.project.default_workflow_id)?.id ?? offered[0]?.id;
}

// The Video workflow is started from the Videos tab, never from this dialog
// (docs/video-plan.md, Sub-project 3), so it is not on offer here.
export function offeredWorkflows(project: ProjectDetail): ProjectDetail['workflows'] {
  return project.workflows.filter(w => w.target !== 'video');
}

// A workflow id as this dialog may hold it: one it offers, else the default.
function offeredWorkflowId(project: ProjectDetail, id: number | null | undefined): number | undefined {
  return offeredWorkflows(project).find(w => w.id === id)?.id ?? defaultWorkflowId(project);
}

export interface NewTaskForm {
  title: string;
  setTitle: (value: string) => void;
  description: string;
  setDescription: (value: string) => void;
  priority: string;
  setPriority: (value: string) => void;
  // How much thinking the ticket is worth, and the one line the drafter gave for
  // it - the reason is read-only here, since it explains a proposal rather than
  // being part of the ticket.
  effortLevel: EffortLevel;
  setEffortLevel: (value: EffortLevel) => void;
  effortReason: string;
  // Task #122: this task's own Autopilot setting - true on, false off, null
  // (the default) follows the feature and then the project. Never seeded from
  // a draft - it is the person's call, not the drafter's.
  autopilot: boolean | null;
  setAutopilot: (value: boolean | null) => void;
  // Whether the task would be driven by Autopilot as chosen: its own setting,
  // else the project's. Undefined for a subtask that follows, whose feature's
  // flag this dialog cannot see.
  driven: boolean | undefined;
  assignee: string;
  setAssignee: (value: string) => void;
  // The workflows the picker offers: every one but the Video workflow.
  workflows: ProjectDetail['workflows'];
  workflowId: string;
  setWorkflowId: (value: string) => void;
  repoIds: number[];
  setRepoIds: React.Dispatch<React.SetStateAction<number[]>>;
  labelIds: number[];
  setLabelIds: React.Dispatch<React.SetStateAction<number[]>>;
  // Product tasks plan, Phase 5a: which existing siblings this subtask (only
  // meaningful with a parentId) waits on, posted as depends_on. Empty for a
  // top-level task - there is nothing to pick from.
  dependsOn: number[];
  setDependsOn: React.Dispatch<React.SetStateAction<number[]>>;
  // Files uploaded before the task exists are held against this token and re-owned to
  // the task when Create is pressed.
  bucket: string;
  // What is on screen, in the shape the drafting agent and the board both speak.
  values: () => TaskDraft;
  // The agent finished: its ticket replaces what the form was holding.
  seedFrom: (draft: TaskDraft | null) => void;
  // The ticket was filed, so the blank draft this dialog was persisting is spent.
  reset: () => void;
  // The words have moved onto a draft row on the server; the blank copy would only
  // come back as a ghost in the next dialog.
  handOver: () => void;
  // A stopped draft gives its words and its files back to the blank dialog that
  // replaces this one, which reads them at mount from exactly these keys.
  restoreBlank: (input: TaskDraft | null, bucket: string | null) => void;
}

export function useNewTaskForm({
  project,
  parentId,
  source,
  seed: seeded,
}: {
  project: ProjectDetail;
  parentId?: number;
  source?: AiDraft | null;
  // Words a caller already has for this ticket, with no draft row behind them
  // (task #140: a finished investigation's recommended follow-up). Read once,
  // at mount, exactly like a draft's - the dialog is keyed by what it opened on.
  seed?: TaskDraft | null;
}): NewTaskForm {
  // A draft the board handed back: a finished one opens as the ticket it wrote, a
  // running or failed one as the words the human typed, so nothing is ever retyped.
  // The dialog is keyed by its source, so this is read once, at mount.
  const seed = (source?.status === 'ready' ? source.draft : source?.input) ?? seeded ?? null;
  // A blank ticket's title/description survive closing this dialog, switching
  // projects, and coming back; a draft opened from Plan already has its own
  // server-side copy, so it seeds the form instead of fighting with localStorage.
  // A plain seed opts out of the blank draft the same way, and for the same
  // reason: words a caller handed in must not lose to something typed into an
  // unrelated blank dialog days ago.
  const blankKey = `task-new:${project.project.id}:${parentId ?? 'root'}`;
  const draftKey = source || seeded ? null : blankKey;
  const [title, setTitle, clearTitleDraft] = useDraft(draftKey && `${draftKey}:title`, seed?.title ?? '');
  const [description, setDescription, clearDescriptionDraft] = useDraft(
    draftKey && `${draftKey}:description`,
    seed?.description ?? '',
  );
  const [priority, setPriority] = useState(seed?.priority ?? 'P2');
  const [effortLevel, setEffortLevel] = useState<EffortLevel>(seed?.effort_level ?? 'standard');
  const [effortReason, setEffortReason] = useState(seed?.effort_reason ?? '');
  // Unlike title/description, this is never seeded from a draft - it is the
  // person's call, not the drafter's - so its key is always blankKey, not
  // nulled out while a source is active. That is what lets it survive the
  // board remounting this dialog under a new key the moment "Generate with
  // AI" hands back a draft row (Board.tsx keys NewTaskModal by draft id).
  const [autopilotOn, setAutopilotOn, clearAutopilotDraft] = useDraft(`${blankKey}:autopilot`, '');
  const [workflowId, setWorkflowId] = useState(() => String(offeredWorkflowId(project, seed?.workflow_id) ?? ''));
  const isVideo = project.workflows.find(w => w.id === Number(workflowId))?.target === 'video';
  // '' follows; '1' (also what older drafts stored) is on; '0' is off. Never on for a
  // video task: its storyboard and cut are human gates by design, so it is explicitly off.
  const autopilot: boolean | null = isVideo ? false : autopilotOn === '1' ? true : autopilotOn === '0' ? false : null;
  const setAutopilot = (value: boolean | null) => setAutopilotOn(value === null ? '' : value ? '1' : '0');
  const projectDrives = !!project.project.autopilot && !project.project.autopilot_paused_reason;
  const driven = isVideo ? false : (autopilot ?? (parentId ? undefined : projectDrives));
  const [assignee, setAssignee] = useState('');
  // No project fallback: a task carries no repositories until a person attaches one
  // or a seed already carries them (an AI draft, or words handed back from a stopped
  // one). Silently picking one for a person who typed nothing about it is exactly the
  // guessing this dialog is meant to stop doing.
  const [repoIds, setRepoIds] = useState<number[]>(() => seed?.repo_ids ?? []);
  const [labelIds, setLabelIds] = useState<number[]>(seed?.label_ids ?? []);
  const [dependsOn, setDependsOn] = useState<number[]>([]);

  // The token has to survive the same round trips the title and description do: a
  // blank draft persists it exactly like them, and a draft coming back from the agent
  // carries the token it was staged from (source.attachment_bucket) rather than a
  // fresh one - otherwise the files it was written with would be orphaned in a bucket
  // the review never asks about.
  const [bucket, setBucket] = useStickyValue(
    draftKey && `${draftKey}:bucket`,
    () => source?.attachment_bucket ?? newBucket(),
  );

  const values = (): TaskDraft => ({
    title,
    description,
    priority,
    workflow_id: workflowId ? Number(workflowId) : null,
    repo_ids: repoIds,
    label_ids: labelIds,
    effort_level: effortLevel,
    effort_reason: effortReason,
  });

  const seedFrom = (draft: TaskDraft | null) => {
    if (!draft) return;
    setTitle(draft.title);
    setDescription(draft.description);
    setPriority(draft.priority);
    setEffortLevel(draft.effort_level ?? 'standard');
    setEffortReason(draft.effort_reason ?? '');
    setWorkflowId(String(offeredWorkflowId(project, draft.workflow_id) ?? ''));
    setRepoIds(draft.repo_ids);
    setLabelIds(draft.label_ids);
  };

  const reset = () => {
    clearTitleDraft();
    clearDescriptionDraft();
    setPriority('P2');
    setEffortLevel('standard');
    setEffortReason('');
    clearAutopilotDraft();
    setAssignee('');
    setLabelIds([]);
    setRepoIds([]);
    setDependsOn([]);
    setBucket(newBucket());
  };

  const handOver = () => {
    clearTitleDraft();
    clearDescriptionDraft();
    setBucket(newBucket());
  };

  const restoreBlank = (input: TaskDraft | null, restored: string | null) => {
    writeDraft(`${blankKey}:title`, input?.title ?? '');
    writeDraft(`${blankKey}:description`, input?.description ?? '');
    writeDraft(`${blankKey}:bucket`, restored ?? '');
  };

  return {
    title,
    setTitle,
    description,
    setDescription,
    priority,
    setPriority,
    effortLevel,
    setEffortLevel,
    effortReason,
    autopilot,
    setAutopilot,
    driven,
    assignee,
    setAssignee,
    workflows: offeredWorkflows(project),
    workflowId,
    setWorkflowId,
    repoIds,
    setRepoIds,
    labelIds,
    setLabelIds,
    dependsOn,
    setDependsOn,
    bucket,
    values,
    seedFrom,
    reset,
    handOver,
    restoreBlank,
  };
}
