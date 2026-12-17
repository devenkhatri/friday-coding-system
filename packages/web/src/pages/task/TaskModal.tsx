import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { api, type AiDraft, type BoardData, type ProjectDetail, type TaskDetail, type TaskDraft } from '../../api';
import { formatTaskId, Spinner, toastError, useToast } from '../../ui';
import { NewTaskModal } from '../Board';
import { confirmMultiRepoStart } from '../board/shared';
import { followUpSeed } from './followUpSeed';
import { Header } from './Header';
import { PropertiesRail } from './rail';
import { type TaskAt } from './hooks';
import { TabBar } from './tabs/TabBar';
import { ChatTab } from './tabs/chat/ChatTab';
import { ActivityTab, EvidenceTab, MapTab, PlanTab, RunsTab, SpecTab, type TabId, type TabProps } from './tabs';

// The task page: header, tab bar, then the body - the open tab on the left, the
// properties rail on the right (docs/task-tabs-plan.md, "The page"). The thread
// is still how a person drives a task, but it is no longer the only thing the
// page can show: Chat is one tab of seven, and the record - the ask, the plan, the
// runs, the evidence, the audit log - has a place of its own again.
//
// The shell owns the tab, the anchor and the data every tab reads; a tab takes
// TabProps (tabs/types.ts) and nothing else.

export default function TaskModal({
  taskId,
  project,
  initialTab,
  initialAt,
  onTabChange,
  onClose,
  onOpenTask,
}: {
  taskId: number;
  project: ProjectDetail;
  // Which tab a ?tab= deep link asked for; Chat when there was none.
  initialTab?: TabId;
  // Where inside the Chat tab a ?at= deep link asked to land.
  initialAt?: TaskAt;
  // Reported so the page that owns the URL can keep ?tab= in step.
  onTabChange?: (tab: TabId) => void;
  onClose: () => void;
  onOpenTask: (id: number) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [subtaskOpen, setSubtaskOpen] = useState(false);
  // The AI draft the subtask dialog is showing, if Generate with AI was pressed on
  // it. A subtask's parent lives only in this dialog's props, so unlike the board -
  // which can reopen a Drafting row from scratch - this dialog has to stay open and
  // follow the draft itself, or the parent id would be lost when it closed.
  const [subtaskDraft, setSubtaskDraft] = useState<AiDraft | null>(null);
  // Task #140: the ticket a finished run's report recommended, as the New Task
  // dialog should open on it. Its own state rather than the subtask dialog's,
  // because a follow-up is a task of its own (followUpSeed.ts explains why) -
  // so it carries no parentId, and the dialog only exists while there is a
  // proposal to show.
  const [followUp, setFollowUp] = useState<TaskDraft | null>(null);
  const [starting, setStarting] = useState(false);
  const [tab, setTab] = useState<TabId>(initialTab ?? 'chat');
  // The anchor a goTo asked the next tab to land on, remembered with the tab it
  // was meant for so it is dropped the moment the reader moves on.
  const [anchored, setAnchored] = useState<{ tab: TabId; anchor: string } | null>(null);

  // The URL is the other half of this state: the back button changes the prop,
  // and the tab has to follow it. Guarded on the prop's own value so the round
  // trip through onTabChange - state, URL, prop - settles rather than loops.
  const lastTabProp = useRef(initialTab);
  useEffect(() => {
    if (initialTab === lastTabProp.current) return;
    lastTabProp.current = initialTab;
    setTab(initialTab ?? 'chat');
  }, [initialTab]);

  const goTo = (next: TabId, anchor?: string) => {
    setTab(next);
    setAnchored(anchor ? { tab: next, anchor } : null);
    lastTabProp.current = next;
    onTabChange?.(next);
  };

  const { data, isLoading } = useQuery<TaskDetail>({
    queryKey: ['task', taskId],
    queryFn: () => api.get(`/api/tasks/${taskId}`),
  });

  // Same query key and fetcher the board uses, so this shares its cache instead of
  // fetching a second copy - live draft status updates (running -> ready) land in
  // both places at once. Subscribed while there is a subtask draft to follow, and
  // also whenever this task has subtasks: the Spec tab's "waits for" chips read
  // depsByTask from here, since the task detail payload only ever carries this
  // task's own blockers/blocking, never a child's (Phase 5b).
  const { data: board } = useQuery<BoardData>({
    queryKey: ['board', String(project.project.id)],
    queryFn: () => api.get(`/api/projects/${project.project.id}/board`),
    enabled: !!subtaskDraft || (data?.subtasks.length ?? 0) > 0,
  });
  const subtaskSource = subtaskDraft
    ? ((board?.drafts ?? []).find(d => d.id === subtaskDraft.id) ?? subtaskDraft)
    : null;

  const patch = async (body: Record<string, unknown>) => {
    try {
      await api.patch(`/api/tasks/${taskId}`, body);
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    }
  };

  // A run on this task, from wherever it is asked for. A finished task uses the
  // same call: the branch is still there, so the workflow simply runs again on it.
  const start = async () => {
    // Same warning the board gives: one ticket on two repos is two runs, and the
    // Start button is the last place that can still say so.
    if (data && !confirmMultiRepoStart(data.task, project.repos)) return;
    setStarting(true);
    try {
      await api.post(`/api/tasks/${taskId}/start`, {});
      toast('Run started');
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    } finally {
      setStarting(false);
    }
  };

  const finish = async (action: 'approve' | 'reopen') => {
    try {
      await api.post(`/api/tasks/${taskId}/finish`, { action });
      void qc.invalidateQueries();
      toast(action === 'approve' ? 'Approved and done' : 'Sent back to Ready');
    } catch (err) {
      toastError(err);
    }
  };

  const deleteTask = async () => {
    try {
      await api.del(`/api/tasks/${taskId}`);
      void qc.invalidateQueries();
      onClose();
    } catch (err) {
      toastError(err);
    }
  };

  // Review shortcuts: a = approve, r = reopen (ignored while typing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!data || data.task.status !== 'review') return;
      const el = e.target as HTMLElement;
      if (el.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (e.key === 'a') {
        e.preventDefault();
        void finish('approve');
      }
      if (e.key === 'r') {
        e.preventDefault();
        void finish('reopen');
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  // What every tab reads. Built once here so no tab has to know where any of it
  // comes from, and so a tab added later gets the same deal as the seven.
  const tabProps: TabProps | null = data
    ? {
        data,
        project,
        patch,
        start,
        starting,
        finish,
        onOpenTask,
        onNewSubtask: () => {
          setSubtaskDraft(null);
          setSubtaskOpen(true);
        },
        onFollowUp: proposal => setFollowUp(followUpSeed(proposal, data.task, project)),
        depsByTask: board?.depsByTask,
        goTo,
        anchor: anchored?.tab === tab ? anchored.anchor : null,
      }
    : null;

  // Radix dialog rather than a hand-rolled overlay: focus trap, scroll lock, and
  // Escape that closes only the topmost layer when the subtask dialog is stacked on top.
  return (
    <DialogPrimitive.Root
      open
      onOpenChange={next => {
        if (!next) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/55 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          onInteractOutside={e => {
            if ((e.target as Element | null)?.closest?.('[data-friday-assistant]')) e.preventDefault();
          }}
          // 1480 x 94vh, capped at 96vw: a clear step up from the old
          // 1160 x 90vh so the chat has room beside the rail, while a strip of
          // the board still frames it on a 1920-wide window and it never
          // scrolls sideways on a narrower one.
          className="fixed z-50 left-1/2 top-[3vh] -translate-x-1/2 w-[1480px] max-w-[96vw] h-[94vh] bg-panel border border-bord rounded-xl shadow-[var(--shadow)] flex flex-col overflow-hidden data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 duration-150 max-lg:inset-0 max-lg:top-0 max-lg:left-0 max-lg:translate-x-0 max-lg:w-full max-lg:max-w-full max-lg:h-full max-lg:rounded-none max-lg:border-0 safe-top safe-bottom"
        >
          <DialogPrimitive.Title className="sr-only">
            {data
              ? `${formatTaskId(project.project.prefix, data.task.task_number, data.task.id)}: ${data.task.title}`
              : `Task #${taskId}`}
          </DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">Task details</DialogPrimitive.Description>
          {isLoading || !data || !tabProps ? (
            <div className="p-16 flex justify-center">
              <Spinner />
            </div>
          ) : (
            <>
              <Header
                data={data}
                project={project}
                patch={patch}
                start={start}
                starting={starting}
                finish={finish}
                onClose={onClose}
                onOpenTask={onOpenTask}
                onDelete={project.project.role === 'admin' ? deleteTask : undefined}
              />
              <TabBar data={data} active={tab} onSelect={next => goTo(next)} />
              {/* The body. Column under lg, where the rail is a disclosure that
                  comes first; two columns above it, where lg:order-2 puts the
                  same rail back on the right of the open tab. */}
              <div className="flex-1 min-h-0 flex max-lg:flex-col">
                <PropertiesRail
                  data={data}
                  project={project}
                  patch={patch}
                  start={start}
                  starting={starting}
                  finish={finish}
                  onDelete={project.project.role === 'admin' ? deleteTask : undefined}
                />
                <div
                  id="task-tab-panel"
                  role="tabpanel"
                  aria-labelledby={`task-tab-${tab}`}
                  // Chat lays itself out - the thread scrolls, the box stays
                  // pinned under it - so the shell only scrolls the record tabs. Those
                  // get bottom clearance on a phone: the assistant's floating button
                  // sits over the last lines (an empty state, a Download button).
                  className={`flex-1 min-w-0 min-h-0 lg:order-1 ${
                    tab === 'chat' ? 'flex flex-col' : 'overflow-y-auto px-6 py-5 max-sm:pb-24'
                  }`}
                >
                  {tab === 'chat' && <ChatTab {...tabProps} initialAt={initialAt} />}
                  {tab === 'spec' && <SpecTab {...tabProps} />}
                  {tab === 'plan' && <PlanTab {...tabProps} />}
                  {tab === 'runs' && <RunsTab {...tabProps} />}
                  {tab === 'map' && <MapTab {...tabProps} />}
                  {tab === 'evidence' && <EvidenceTab {...tabProps} />}
                  {tab === 'activity' && <ActivityTab {...tabProps} />}
                </div>
              </div>
            </>
          )}
          {data && (
            <NewTaskModal
              key={subtaskDraft ? `draft-${subtaskDraft.id}` : 'new'}
              open={subtaskOpen}
              onClose={() => setSubtaskOpen(false)}
              project={project}
              parentId={data.task.id}
              siblings={data.subtasks}
              source={subtaskSource}
              onDrafting={d => setSubtaskDraft(d)}
              onDiscardSource={() => setSubtaskDraft(null)}
              // A saved subtask just joins the list this dialog already shows; a
              // started one is opened the same way any other subtask row is.
              onCreated={(t, { started }) => {
                if (started) onOpenTask(t.id);
              }}
            />
          )}
          {/* Task #140. Mounted only while there is a proposal, so the words it
              opens on are read once and the dialog is genuinely fresh each
              time someone presses the button. */}
          {followUp && (
            <NewTaskModal
              open
              onClose={() => setFollowUp(null)}
              project={project}
              seed={followUp}
              onCreated={(t, { started }) => {
                if (started) onOpenTask(t.id);
              }}
            />
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
