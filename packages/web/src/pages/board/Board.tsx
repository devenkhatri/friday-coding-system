import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useOutletContext, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { GitBranch, Check, Inbox, GitMerge } from 'lucide-react';
import {
  api,
  FIX_CONFLICTS_INSTRUCTION,
  type AiDraft,
  type BoardData,
  type BoardQuestion,
  type CreatedTask,
  type DocBreakdownResult,
  type ProjectDetail,
  type RunEvent,
  type Task,
  type TaskDetail,
} from '../../api';
import { useLiveEvent } from '../../live';
import { Button, formatTaskId, Spinner, toastError, useToast } from '../../ui';
import TaskModal from '../TaskModal';
import { type TaskAt } from '../task/hooks';
import { TAB_IDS, type TabId } from '../task/tabs/types';
import { FoldUpdatesDialog } from '../../components/FoldUpdatesDialog';
import { ReviewRow } from './rows';
import { PlanColumn } from './PlanColumn';
import { RunStrip } from './RunStrip';
import { LeadCard } from './LeadCard';
import { UmbrellaCard } from './UmbrellaCard';
import { NeedYouLine } from './NeedYou';
import { onlyNeedingYou } from './needYouFilter';
import { BoardToolbar } from './BoardToolbar';
import { runModePatch, type RunMode } from './runMode';
import { MergeAllPanel } from './MergeAllPanel';
import { DoneDialog } from './DoneDialog';
import { NewTaskModal } from './NewTaskModal';
import { BreakdownModal } from '../planMode/BreakdownModal';
import { buildConsoleItems } from './consoleItems';
import { confirmMultiRepoStart, finishedAt, formatEvent, isToday } from './shared';

// Where a deep link should land inside the task page (docs/task-tabs-plan.md,
// "Deep links"). `?at=` is a place in the Chat tab and nothing else: the plan
// card, the review card, or the box. The one survivor of the old `?tab=`/
// `?focus=` pair is `tab=technical&focus=composer`, which only ever meant the
// box - every other old `tab=` is a tab again, and readTab below takes it.
function readAt(at: string | null, tab: string | null, focus: string | null): TaskAt | undefined {
  if (at === 'plan' || at === 'review' || at === 'composer') return at;
  if (tab === 'technical' && focus === 'composer') return 'composer';
  return undefined;
}

// Task #137: what is being dragged across the Plan lists. A real card moves
// between Up next and Backlog; a finished AI draft from the Drafting section is
// not a task yet, so letting go of one confirms it into a task at the place it
// landed. A draft still being written, or one that failed, has no ticket to
// confirm and never starts a drag at all (rows.tsx's DraftRow).
type DragItem = { kind: 'task'; task: Task } | { kind: 'draft'; draft: AiDraft };

// Which tab a `?tab=` deep link asked for. The six current values name
// themselves; the four the six tabs had before PR #138 map onto their heir, so
// a bookmark, a push notification or an old chat message still lands somewhere
// that makes sense. Anything else is undefined, which the dialog reads as Chat.
function readTab(tab: string | null): TabId | undefined {
  if (tab && (TAB_IDS as readonly string[]).includes(tab)) return tab as TabId;
  if (tab === 'plans') return 'plan';
  if (tab === 'technical') return 'runs';
  if (tab === 'overview' || tab === 'discussion') return 'chat';
  return undefined;
}

// Phase 2: the operator board. Three zones mapped to the operator's three jobs:
//   Plan (feed the machine)  - backlog + the Ready queue the scheduler pulls from
//   Run console (unblock it) - live strips, blocked runs float up with inline MCQs
//   Review inbox (judge it)  - diffstat + approve/reopen per row
// Design rationale: The Operator's Board.

export default function Board() {
  const { projectId } = useParams();
  const project = useOutletContext<ProjectDetail>();
  const qc = useQueryClient();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const [newOpen, setNewOpen] = useState(false);
  // The AI draft the new-task dialog was opened from, if any; null is a blank form.
  const [draftSource, setDraftSource] = useState<AiDraft | null>(null);
  const [doneOpen, setDoneOpen] = useState(false);
  const [foldTask, setFoldTask] = useState<{ id: number; title: string } | null>(null);
  const [filterAssignee, setFilterAssignee] = useState('');
  const [filterLabel, setFilterLabel] = useState('');
  // docs/autopilot-plan.md, Chunk G2: only the tasks the "N need you" badge counts.
  const [needYouOnly, setNeedYouOnly] = useState(false);
  const [liveLines, setLiveLines] = useState<Record<number, string>>({});
  const [draftEvents, setDraftEvents] = useState<Record<number, RunEvent>>({});
  const [busyId, setBusyId] = useState<number | null>(null);
  const [mobileZone, setMobileZone] = useState<'plan' | 'console' | 'review'>('console');
  const [drag, setDrag] = useState<DragItem | null>(null);
  const [dropHint, setDropHint] = useState<string | null>(null); // 'ready' | 'backlog' | `before-<id>`
  // A finished Merge All run's summary stays up until dismissed or a new run
  // replaces it; keyed by started_at so a fresh run always reappears.
  const [dismissedMergeAllAt, setDismissedMergeAllAt] = useState<string | null>(null);
  // Workflow simplification plan, Phase 4: what a finished umbrella's "Next
  // wave" button opened - the same review dialog a plan document's own Break
  // down action opens (pages/docs/Docs.tsx), reused here so the new tickets
  // land under the same umbrella instead of a rival one.
  const [nextWave, setNextWave] = useState<{ docId: number; title: string; result: DocBreakdownResult } | null>(null);

  const { data, isLoading } = useQuery<BoardData>({
    queryKey: ['board', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/board`),
  });

  useLiveEvent('run_event', m => {
    const line = formatEvent(m.event);
    if (line) setLiveLines(prev => ({ ...prev, [m.run_id]: line }));
  });

  // Drafting runs detached on the server, so its activity arrives here rather than in
  // the response to any request this tab made. The board payload carries the last step
  // as well, which is what a tab that reloaded mid-draft shows until the next one.
  useLiveEvent('draft_event', m => setDraftEvents(prev => ({ ...prev, [m.draft_id]: m.event })));

  // Task #50: the assistant's open_draft action lands here with the draft named in the
  // URL, the same way open_task does with ?task= - the board is the only thing that can
  // pop the review dialog, since the assistant does not render it. Unlike ?task=, the
  // dialog's open state lives in draftSource/newOpen rather than the URL, so the param
  // is a one-shot trigger: it is dropped once handled.
  useEffect(() => {
    const draftId = params.get('draft');
    if (!draftId || !data) return;
    const d = (data.drafts ?? []).find(x => x.id === Number(draftId));
    if (d) {
      setDraftSource(d);
      setNewOpen(true);
    }
    params.delete('draft');
    setParams(params, { replace: true });
  }, [data, params, setParams]);

  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick(x => x + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  // n = new task, anywhere on the board while not typing and no dialog is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'n' || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement;
      if (el.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return;
      if (params.get('task')) return;
      e.preventDefault();
      setDraftSource(null);
      setNewOpen(true);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [params]);

  const openTaskId = params.get('task') ? Number(params.get('task')) : null;
  // Video tasks live on the Videos tab, never the board: a link that names one
  // (the dashboard's Waiting on you, an old bookmark) is sent there rather than
  // opening it over the board. Same query as the dialog's, so it costs no request.
  const navigate = useNavigate();
  const { data: openDetail } = useQuery<TaskDetail>({
    queryKey: ['task', openTaskId],
    queryFn: () => api.get(`/api/tasks/${openTaskId}`),
    enabled: openTaskId != null,
  });
  const openIsVideo = openDetail?.target === 'video';
  useEffect(() => {
    if (openIsVideo && openTaskId != null)
      navigate(`/projects/${projectId}/videos?task=${openTaskId}`, { replace: true });
  }, [openIsVideo, openTaskId, projectId, navigate]);
  // ?at= lets a board action land on the card of the ticket it is about - "View
  // plan" opens on the plan step - and keeps that deep link shareable.
  const openTaskAt = readAt(params.get('at'), params.get('tab'), params.get('focus'));
  // A place in the thread is a place in the Chat tab, so `?at=` settles the tab
  // as well - including for `tab=technical&focus=composer`, whose tab half would
  // otherwise say Runs.
  const openTaskTab = openTaskAt ? 'chat' : readTab(params.get('tab'));
  const openTask = (id: number, at?: TaskAt, tab?: TabId) => {
    params.set('task', String(id));
    if (at) params.set('at', at);
    else params.delete('at');
    // Chat is the default, so it is said by leaving the param off.
    if (tab && tab !== 'chat') params.set('tab', tab);
    else params.delete('tab');
    // `focus` was only ever read alongside the old `tab`; never written again.
    params.delete('focus');
    setParams(params, { replace: false });
  };
  // Switching tabs inside the open dialog is not a place a person means to come
  // back to with the back button, so it replaces the entry rather than adding one.
  const setTaskTab = (tab: TabId) => {
    if (tab === 'chat') params.delete('tab');
    else params.set('tab', tab);
    // The deep link has been read and acted on; leaving it would send a reload
    // back to a card the reader has already moved past.
    params.delete('at');
    params.delete('focus');
    setParams(params, { replace: true });
  };
  const closeTask = () => {
    params.delete('task');
    params.delete('at');
    params.delete('tab');
    params.delete('focus');
    setParams(params, { replace: false });
  };

  const labelById = useMemo(() => new Map(project.labels.map(l => [l.id, l])), [project.labels]);
  const memberById = useMemo(() => new Map(project.members.map(m => [m.id, m])), [project.members]);

  const filtered = useMemo(() => {
    let tasks = data?.tasks ?? [];
    if (filterAssignee) tasks = tasks.filter(t => String(t.assignee_id ?? '') === filterAssignee);
    if (filterLabel) tasks = tasks.filter(t => t.label_ids.includes(Number(filterLabel)));
    if (needYouOnly) tasks = onlyNeedingYou(tasks, data?.tasks ?? [], data?.needYou);
    return tasks;
  }, [data, filterAssignee, filterLabel, needYouOnly]);

  if (isLoading || !data)
    return (
      <div className="flex-1 flex items-center justify-center">
        <Spinner />
      </div>
    );

  const byStatus = (s: string) => filtered.filter(t => t.status === s);
  const ready = byStatus('ready');
  const backlog = byStatus('backlog');
  // Auto-run off shows Plan as one list ordered by position alone - status
  // does not group it - so this sorts across both statuses rather than
  // trusting each one's own relative order.
  const planItems = filtered
    .filter(t => t.status === 'ready' || t.status === 'backlog')
    .sort((a, b) => a.position - b.position);
  const review = byStatus('review');
  const done = byStatus('done');
  const mergeAllJob = data.mergeAllJob;
  const mergeAllRunning = mergeAllJob?.status === 'running';
  const showMergeAllPanel = !!mergeAllJob && mergeAllJob.started_at !== dismissedMergeAllAt;
  const doneToday = done.filter(t => isToday(finishedAt(t))).length;
  // The console lists every live run, so its task is looked up among all tasks: a
  // filter (assignee, label, "N need you") narrows the columns, not what is running.
  const taskById = new Map(data.tasks.map(t => [t.id, t]));
  // Product tasks plan, Phase 5b: a parent's children, in whichever status column
  // they are actually sitting in - not just filtered's own ready/backlog slice - so
  // an umbrella card can list one that has already reached Review or Done.
  const childrenByParent = new Map<number, Task[]>();
  for (const t of data.tasks) {
    if (t.parent_id == null) continue;
    const list = childrenByParent.get(t.parent_id) ?? [];
    list.push(t);
    childrenByParent.set(t.parent_id, list);
  }
  const questionByRun = new Map(data.questions.map(q => [q.run_id, q]));
  // Task #122: a question the counter agent is deciding on Autopilot is not yet
  // anyone's to answer, so the "needs an answer" badge and the Console zone's
  // alert dot count only the ones a person actually owns - the strip itself
  // still shows a deciding question, as "Friday is deciding" rather than a
  // summons (RunStrip.tsx).
  const askingCount = data.questions.filter(q => !q.deciding).length;
  // A parked lead (run.parked) has no agent actually running against it right
  // now, even though its own status still reads 'running' - see BoardRun.parked
  // (@friday/shared) - so the badge below must not count it as one of the
  // project's concurrency slots in use.
  const runningCount = data.activeRuns.filter(r => r.status === 'running' && !r.parked).length;
  // Product tasks plan, Phase 5b: an umbrella is never started itself, so it never
  // owns a run of its own - its status still goes to 'running' the moment any
  // child does, and the console zone (built from data.activeRuns, one strip per
  // real run) would otherwise have nowhere to show that. This is that "nowhere":
  // an umbrella whose derived status says work is happening, listed by task
  // rather than by run, alongside the strips for its children's own runs.
  const runningUmbrellas = filtered
    .map(t => ({ t, counts: data.subtaskCounts[t.id] }))
    .filter(
      (x): x is { t: Task; counts: { total: number; done: number } } =>
        !!x.counts && x.counts.total > 0 && (x.t.status === 'running' || x.t.status === 'waiting'),
    );
  // Tickets the AI is writing, or has written and nobody has reviewed yet. They are
  // not tasks and no filter applies to them; they sit at the foot of the column they feed.
  const drafts = data.drafts ?? [];
  // The dialog holds the id it was opened with; the row itself comes from the board's
  // own data, so the agent finishing turns an open Drafting dialog into the review.
  const liveSource = draftSource ? (drafts.find(d => d.id === draftSource.id) ?? draftSource) : null;
  const draftingCount = drafts.filter(d => d.status === 'running').length;
  const draftsReady = drafts.filter(d => d.status === 'ready').length;
  const draftsFailed = drafts.filter(d => d.status === 'error').length;

  // docs/product-tasks-plan.md's grouped run console: one LeadCard per product
  // task with a lead run, one RunStrip for everything else - see
  // consoleItems.ts for why this lives outside Board.tsx.
  const consoleItems = buildConsoleItems(data);

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) toast(ok);
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    }
  };

  // Every draft opens the same dialog, whatever stage it has reached: one still being
  // written narrates itself, a finished one is the ticket to check, a failed one hands
  // back the words that were typed.
  const openDraft = (d: AiDraft) => {
    setDraftSource(d);
    setNewOpen(true);
  };

  const quickStart = async (t: Task) => {
    // Task #79: the scheduler's own queue never starts this while a sibling from
    // the same whiteboard breakdown is unfinished (services/scheduler.ts) - a
    // manual start is a deliberate override, so it warns instead of refusing.
    const blockers = data.depsByTask[t.id];
    if (
      blockers?.length &&
      !window.confirm(
        `${formatTaskId(project.project.prefix, t.task_number, t.id)} waits for ${blockers.map(b => b.title).join(', ')}, which is not done yet. Starting it now risks a merge conflict with that work. Start anyway?`,
      )
    )
      return;
    const held = data.budgetHeldByTask?.[t.id];
    if (held && !window.confirm(`${held} Start it anyway?`)) return;
    if (!confirmMultiRepoStart(t, project.repos)) return;
    setBusyId(t.id);
    await act(
      () => api.post(`/api/tasks/${t.id}/start`, {}),
      `${formatTaskId(project.project.prefix, t.task_number, t.id)} started`,
    );
    setBusyId(null);
  };

  // A small fix on a task that already has a run: the same revise session the
  // ticket's Quick change box sends, reachable from the row it belongs to.
  const followUp = async (t: Task, instruction: string) => {
    setBusyId(t.id);
    await act(async () => {
      const r = await api.post<{ queued: boolean }>(`/api/tasks/${t.id}/followup`, { instruction });
      toast(
        r.queued
          ? 'Queued; it applies as soon as the current run finishes'
          : 'On it - a quick revise session is starting',
      );
    });
    setBusyId(null);
  };

  // Undo on a finished task: back to review, where the conflict and approval
  // controls live. Approval already keeps the branch, so nothing has to be rebuilt
  // for the task to be workable again.
  const reopenDone = async (t: Task) => {
    setBusyId(t.id);
    await act(
      () => api.post(`/api/tasks/${t.id}/finish`, { action: 'unapprove' }),
      `${formatTaskId(project.project.prefix, t.task_number, t.id)} moved back to In Review`,
    );
    setBusyId(null);
  };

  const answer = async (q: BoardQuestion, text: string) => {
    setBusyId(q.task_id);
    await act(() => api.post(`/api/questions/${q.id}/answer`, { answer: text }), 'Answer sent; agent resuming');
    setBusyId(null);
  };

  const setRunMode = (mode: RunMode) => {
    const pulls = `Friday pulls from Ready (up to ${project.project.max_concurrent} at once)`;
    void act(
      () => api.patch(`/api/projects/${projectId}`, runModePatch(mode)),
      mode === 'paused'
        ? 'Auto-run paused'
        : mode === 'auto'
          ? `Auto-run on: ${pulls}`
          : `Autopilot on: ${pulls}, and confirms hand-offs itself`,
    );
  };

  const setAutoMerge = (on: boolean) => {
    void act(
      () => api.patch(`/api/projects/${projectId}`, { auto_merge: on }),
      on
        ? 'Auto-merge on: a finished task is merged once Friday has taken a second look'
        : 'Auto-merge off: a person merges every pull request',
    );
  };

  // Merges every Review task's PR itself, one at a time, resolving conflicts along
  // the way; each task moves to Done as its PR lands. Confirmed first since it acts
  // on every row in the column in one press. Scoped to exactly the tasks the Review
  // column has on screen right now, so an active assignee/label filter can't leave
  // the confirmation undercounting what the run actually touches.
  const mergeAll = async () => {
    if (
      !confirm(`Merge all ${review.length} pull request${review.length === 1 ? '' : 's'} from Review, one at a time?`)
    )
      return;
    setDismissedMergeAllAt(null);
    await act(
      () => api.post(`/api/projects/${projectId}/merge-all`, { task_ids: review.map(t => t.id) }),
      'Merging Review PRs, one at a time...',
    );
  };

  // Stops every active run in this project. Confirmed first since it acts on
  // everything in the Run console in one press.
  const stopAllRuns = async () => {
    if (!confirm(`Stop all ${data.activeRuns.length} active run(s) in this project?`)) return;
    await act(async () => {
      const r = await api.post<{ stopped: number }>(`/api/projects/${projectId}/stop-all`);
      toast(`${r.stopped} run(s) stopped`);
    });
  };

  // ---------- drag and drop across the plan lists ----------

  // Where a card let go of just above `beforeId` lands, as a position between
  // that row and the one before it (or past the end when it was dropped on the
  // block itself). `movingId` is the card being dragged, left out so it never
  // counts as its own neighbour; a task being created has none yet.
  //
  // Auto-run off collapses Plan into one list ordered by position alone, so a
  // reorder there must find neighbours across both statuses rather than only
  // the target status's own list.
  const positionFor = (status: 'backlog' | 'ready', beforeId: number | null, movingId?: number): number => {
    const list = (project.project.auto_run ? (status === 'ready' ? ready : backlog) : planItems).filter(
      x => x.id !== movingId,
    );
    if (beforeId == null) return (list.at(-1)?.position ?? 0) + 1000;
    const idx = list.findIndex(x => x.id === beforeId);
    const prev = idx > 0 ? list[idx - 1].position : 0;
    return (prev + (list[idx]?.position ?? prev + 2000)) / 2;
  };

  const moveTask = async (t: Task, status: 'backlog' | 'ready', beforeId: number | null) => {
    await act(() => api.patch(`/api/tasks/${t.id}`, { status, position: positionFor(status, beforeId, t.id) }));
  };

  // Task #137: dropping a finished draft into Plan is the human confirming it,
  // so this is the same create the review dialog's own Save does - the ticket
  // the agent wrote, its attachments re-owned, and a spec whose v1 says it came
  // from the drafter - followed by the move that puts it where it was let go of,
  // since the create route always appends to the end of Backlog. The draft row
  // is then retired exactly as the dialog retires a draft it has taken over.
  // Everything a person's own hand decides (assignee, autopilot, dependencies)
  // stays unset - the drafter never had a say in those either.
  const confirmDraftAt = async (d: AiDraft, status: 'backlog' | 'ready', beforeId: number | null) => {
    const ticket = d.draft;
    if (!ticket) return;
    await act(async () => {
      const t = await api.post<CreatedTask>(`/api/projects/${projectId}/tasks`, {
        ...ticket,
        attachment_bucket: d.attachment_bucket,
        spec_source: 'improve',
      });
      await api.patch(`/api/tasks/${t.id}`, { status, position: positionFor(status, beforeId) });
      await api.del(`/api/task-drafts/${d.id}`).catch(() => {
        /* already gone */
      });
      toast(`${formatTaskId(project.project.prefix, t.task_number, t.id)} created from the draft`);
    });
  };

  const dropOn = (status: 'backlog' | 'ready', beforeId: number | null) => (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDropHint(null);
    if (drag?.kind === 'task') void moveTask(drag.task, status, beforeId);
    if (drag?.kind === 'draft') void confirmDraftAt(drag.draft, status, beforeId);
    setDrag(null);
  };

  // Auto-run off: dropping within the single Plan list reorders without moving
  // a task between backlog and ready - the status stays whatever it already was.
  // A draft has no status to keep, so a confirmed one lands in Backlog, which is
  // where every newly created task starts.
  const dropOnPlan = (beforeId: number | null) => (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDropHint(null);
    if (drag?.kind === 'task') void moveTask(drag.task, drag.task.status as 'backlog' | 'ready', beforeId);
    if (drag?.kind === 'draft') void confirmDraftAt(drag.draft, 'backlog', beforeId);
    setDrag(null);
  };

  const allowDrop = (hint: string) => (e: React.DragEvent) => {
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    setDropHint(hint);
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <BoardToolbar
        project={project}
        needYou={data.needYou}
        pendingProposals={data.pendingProposals}
        runningCount={runningCount}
        draftsFailed={draftsFailed}
        draftsReady={draftsReady}
        draftingCount={draftingCount}
        askingCount={askingCount}
        reviewCount={review.length}
        doneToday={doneToday}
        activeRunCount={data.activeRuns.length}
        needYouOnly={needYouOnly}
        filterAssignee={filterAssignee}
        filterLabel={filterLabel}
        onNewTask={() => {
          setDraftSource(null);
          setNewOpen(true);
        }}
        onToggleNeedYou={() => setNeedYouOnly(on => !on)}
        onOpenDone={() => setDoneOpen(true)}
        onOpenTask={openTask}
        onRunMode={setRunMode}
        onAutoMerge={setAutoMerge}
        onStopAll={() => void stopAllRuns()}
        onFilterAssignee={setFilterAssignee}
        onFilterLabel={setFilterLabel}
      />

      {/* Below xl the zones become tabs; one full-height zone at a time. */}
      <div className="xl:hidden shrink-0 flex gap-1.5 px-3 pt-2.5">
        {(
          [
            {
              id: 'plan',
              label: 'Plan',
              count: ready.length + backlog.length + drafts.length,
              alert: draftsReady + draftsFailed > 0,
            },
            {
              id: 'console',
              label: 'Console',
              count: consoleItems.length + runningUmbrellas.length,
              alert: askingCount > 0,
            },
            { id: 'review', label: 'Review', count: review.length, alert: false },
          ] as const
        ).map(z => (
          <button
            key={z.id}
            onClick={() => setMobileZone(z.id)}
            className={`flex-1 h-9 rounded-lg text-[13px] font-medium inline-flex items-center justify-center gap-1.5 border transition-colors ${
              mobileZone === z.id ? 'border-accent bg-accent-soft text-accent' : 'border-bord text-muted'
            }`}
          >
            {z.label}
            {z.count > 0 && <span className="text-[11px] opacity-75">{z.count}</span>}
            {z.alert && <span className="w-1.5 h-1.5 rounded-full bg-warn pulse-dot" />}
          </button>
        ))}
      </div>

      {/* ---------- three zones ---------- */}
      <div className="flex-1 min-h-0 grid gap-3 p-3.5 max-xl:p-3 overflow-hidden grid-cols-1 xl:grid-cols-[280px_minmax(0,1fr)_300px]">
        <PlanColumn
          mobileZone={mobileZone}
          autoRun={project.project.auto_run}
          ready={ready}
          backlog={backlog}
          planItems={planItems}
          drafts={drafts}
          draftEvents={draftEvents}
          prefix={project.project.prefix}
          lastRunByTask={data.lastRunByTask}
          prsByTask={data.prsByTask}
          depsByTask={data.depsByTask}
          budgetHeldByTask={data.budgetHeldByTask}
          needYou={data.needYou}
          subtaskCounts={data.subtaskCounts}
          childrenByParent={childrenByParent}
          labelById={labelById}
          memberById={memberById}
          busyId={busyId}
          dropHint={dropHint}
          onDragStart={t => setDrag({ kind: 'task', task: t })}
          onDraftDragStart={d => setDrag({ kind: 'draft', draft: d })}
          onDragEnd={() => {
            setDrag(null);
            setDropHint(null);
          }}
          allowDrop={allowDrop}
          dropOn={dropOn}
          dropOnPlan={dropOnPlan}
          onOpenTask={id => openTask(id)}
          onRun={t => void quickStart(t)}
          onOpenDraft={d => openDraft(d)}
          onDismissDraft={d => void act(() => api.del(`/api/task-drafts/${d.id}`))}
        />

        {/* ----- RUN CONSOLE ----- */}
        <section
          data-assistant-scroll="Run console"
          className={`flex-col min-h-0 bg-panel border border-bord rounded-xl overflow-hidden ${mobileZone === 'console' ? 'flex' : 'hidden'} xl:flex`}
        >
          <header className="shrink-0 flex items-center gap-2 px-3.5 h-10 border-b border-bord">
            <GitBranch size={13} className="text-accent" />
            <span className="font-display text-[11.5px] font-bold text-muted uppercase tracking-wider">
              Run console
            </span>
            <span className="flex-1" />
            <span className="text-[11px] text-faint">{consoleItems.length + runningUmbrellas.length} active</span>
          </header>
          <div className="flex-1 min-h-0 overflow-y-auto p-2.5 space-y-2.5">
            {consoleItems.length === 0 && runningUmbrellas.length === 0 && (
              <div className="h-full flex flex-col items-center justify-center text-center text-faint py-14">
                <GitBranch size={22} className="mb-2 opacity-50" />
                <div className="text-[13px]">No agents working right now.</div>
                {/* With Auto-run off there is no queue to speak of: work starts from the
                    play button on a task in Plan, or from Start working on a new one. */}
                <div className="text-[12px] mt-1">
                  {project.project.auto_run
                    ? 'Queue a task on the left and it shows up here.'
                    : 'Press ▶ on a task in Plan, or Start working on a new one, and it shows up here.'}
                </div>
              </div>
            )}
            {runningUmbrellas.map(({ t, counts }) => (
              <div key={t.id}>
                <UmbrellaCard
                  zone="console"
                  t={t}
                  prefix={project.project.prefix}
                  counts={counts}
                  subtasks={childrenByParent.get(t.id) ?? []}
                  blockers={data.depsByTask[t.id]}
                  labelById={labelById}
                  memberById={memberById}
                  projectId={projectId}
                  planDocId={data.planDocByTask[t.id] ?? null}
                  onNextWave={result => setNextWave({ docId: data.planDocByTask[t.id], title: t.title, result })}
                  onOpen={() => openTask(t.id)}
                  onOpenChild={id => openTask(id)}
                />
                <NeedYouLine item={data.needYou?.tasks[t.id]} />
              </div>
            ))}
            {consoleItems.map(item => {
              const run = item.run;
              const t = taskById.get(run.task_id);
              if (item.kind === 'lead') {
                return (
                  <LeadCard
                    key={run.id}
                    lead={item.lead}
                    run={run}
                    task={t}
                    prefix={project.project.prefix}
                    children={item.children}
                    questionByRun={questionByRun}
                    liveLines={liveLines}
                    busy={busyId === run.task_id}
                    onOpen={() => openTask(run.task_id)}
                    onOpenPlan={() => openTask(run.task_id, 'plan')}
                    onOpenComposer={() => openTask(run.task_id, 'composer')}
                    onAnswer={(q, text) => void answer(q, text)}
                    onCancel={() => void act(() => api.post(`/api/runs/${run.id}/cancel`, {}), 'Task run canceled')}
                  />
                );
              }
              const q = questionByRun.get(run.id);
              return (
                <div key={run.id}>
                  <RunStrip
                    run={run}
                    task={t}
                    prefix={project.project.prefix}
                    question={q}
                    liveLine={liveLines[run.id] ?? run.last_line}
                    busy={busyId === run.task_id}
                    onOpen={() => openTask(run.task_id)}
                    onOpenPlan={() => openTask(run.task_id, 'plan')}
                    onOpenComposer={() => openTask(run.task_id, 'composer')}
                    onAnswer={text => {
                      if (q) void answer(q, text);
                    }}
                    onCancel={() => void act(() => api.post(`/api/runs/${run.id}/cancel`, {}), 'Run canceled')}
                  />
                  <NeedYouLine item={data.needYou?.tasks[run.task_id]} />
                </div>
              );
            })}
          </div>
        </section>

        {/* ----- REVIEW INBOX ----- */}
        <section
          data-assistant-scroll="Review"
          className={`flex-col min-h-0 bg-panel border border-bord rounded-xl overflow-hidden ${mobileZone === 'review' ? 'flex' : 'hidden'} xl:flex`}
        >
          <header className="shrink-0 flex items-center gap-2 px-3.5 h-10 border-b border-bord">
            <Inbox size={13} className="text-ok" />
            <span className="font-display text-[11.5px] font-bold text-muted uppercase tracking-wider">Review</span>
            <span className="flex-1" />
            {review.length > 0 && (
              <Button
                size="sm"
                variant="ghost"
                disabled={mergeAllRunning}
                onClick={() => void mergeAll()}
                title="Merge every Review task's pull request, one at a time - a merge conflict is resolved automatically rather than skipped"
              >
                {mergeAllRunning ? <Spinner className="shrink-0" /> : <GitMerge size={12} />} Merge all
              </Button>
            )}
            <span className="text-[11px] text-faint">{review.length}</span>
          </header>
          <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-2">
            {showMergeAllPanel && mergeAllJob && (
              <MergeAllPanel job={mergeAllJob} onDismiss={() => setDismissedMergeAllAt(mergeAllJob.started_at)} />
            )}
            {review.length === 0 && (
              <div className="h-full flex flex-col items-center justify-center text-center text-faint py-14">
                <Check size={22} className="mb-2 opacity-50" />
                <div className="text-[13px]">Inbox zero.</div>
                <div className="text-[12px] mt-1">Finished runs land here for your judgment.</div>
              </div>
            )}
            {review.map(t => {
              const finish = (action: 'approve' | 'reopen') =>
                void act(
                  () => api.post(`/api/tasks/${t.id}/finish`, { action }),
                  `${formatTaskId(project.project.prefix, t.task_number, t.id)} ${action === 'approve' ? 'approved' : 'reopened'}`,
                );
              // Product tasks plan, Phase 5b: an umbrella's status also goes to
              // 'review' once every child is review or done, so it lands in this
              // same column - the card, not the plain row, since it has no PR or
              // diff of its own to show. Approve still means the same thing for
              // it (Mark done), so it reuses the very handler ReviewRow gets.
              const counts = data.subtaskCounts[t.id];
              if (counts && counts.total > 0) {
                return (
                  <div key={t.id}>
                    <UmbrellaCard
                      zone="review"
                      t={t}
                      prefix={project.project.prefix}
                      counts={counts}
                      subtasks={childrenByParent.get(t.id) ?? []}
                      blockers={data.depsByTask[t.id]}
                      labelById={labelById}
                      memberById={memberById}
                      busy={busyId === t.id}
                      projectId={projectId}
                      planDocId={data.planDocByTask[t.id] ?? null}
                      onNextWave={result => setNextWave({ docId: data.planDocByTask[t.id], title: t.title, result })}
                      onOpen={() => openTask(t.id)}
                      onOpenChild={id => openTask(id)}
                      onFinish={finish}
                    />
                    <NeedYouLine item={data.needYou?.tasks[t.id]} />
                  </div>
                );
              }
              return (
                <div key={t.id}>
                  <ReviewRow
                    t={t}
                    prefix={project.project.prefix}
                    lastRun={data.lastRunByTask[t.id]}
                    prUrls={data.prsByTask[t.id]}
                    openUpdateCount={data.openUpdateCounts[t.id] ?? 0}
                    busy={busyId === t.id}
                    onOpen={() => openTask(t.id)}
                    onFixConflicts={() => void followUp(t, FIX_CONFLICTS_INSTRUCTION)}
                    onFold={() => setFoldTask({ id: t.id, title: t.title })}
                    onFinish={finish}
                  />
                  <NeedYouLine item={data.needYou?.tasks[t.id]} />
                </div>
              );
            })}
          </div>
        </section>
      </div>

      <DoneDialog
        open={doneOpen}
        onClose={() => setDoneOpen(false)}
        tasks={done}
        project={project}
        prsByTask={data.prsByTask}
        subtaskCounts={data.subtaskCounts}
        busyId={busyId}
        onOpen={id => {
          setDoneOpen(false);
          openTask(id);
        }}
        onRerun={t => void quickStart(t)}
        onFollowUp={(t, instruction) => void followUp(t, instruction)}
        onReopen={t => void reopenDone(t)}
        projectId={projectId ?? ''}
        planDocByTask={data.planDocByTask}
        onNextWave={(docId, title, result) => setNextWave({ docId, title, result })}
      />

      {/* Workflow simplification plan, Phase 4: Next wave on a finished umbrella
          opens the same review dialog a plan document's own breakdown does -
          docId keeps the batch route landing the new tickets on this same
          umbrella instead of opening a rival one. */}
      {nextWave && (
        <BreakdownModal
          tasks={nextWave.result.tasks}
          project={project}
          sessionId={nextWave.result.session_id}
          sessionName={nextWave.title}
          docId={nextWave.docId}
          onClose={() => setNextWave(null)}
        />
      )}

      {/* The Review row's nudge, never a gate: this dialog only ever opens by a human
          pressing Fold, and writes nothing until they press Save inside it. */}
      {foldTask && (
        <FoldUpdatesDialog taskId={foldTask.id} taskTitle={foldTask.title} onClose={() => setFoldTask(null)} />
      )}

      {/* Keyed by which draft it is showing, not by that draft's state: a row that
          finishes while the dialog is open must move it from Drafting to the review in
          place, not remount it and lose the edits. A blank one keeps whatever was
          typed, as it always has. */}
      <NewTaskModal
        key={draftSource ? `draft-${draftSource.id}` : 'new'}
        open={newOpen}
        onClose={() => setNewOpen(false)}
        project={project}
        source={liveSource}
        onDrafting={d => setDraftSource(d)}
        onDiscardSource={() => setDraftSource(null)}
        // A started task opens straight onto the run it just kicked off; a saved
        // one stays put in Backlog, and the toast already said where to find it.
        onCreated={(t, { started }) => {
          if (started) openTask(t.id);
        }}
      />
      {openTaskId != null && !openIsVideo && (
        <TaskModal
          taskId={openTaskId}
          project={project}
          initialTab={openTaskTab}
          initialAt={openTaskAt}
          onTabChange={setTaskTab}
          onClose={closeTask}
          onOpenTask={openTask}
        />
      )}
    </div>
  );
}
