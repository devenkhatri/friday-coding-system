import { ConnectedTools } from '../components/ConnectedTools';
import { useEffect, useRef, useState } from 'react';
import { useOutletContext, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PenLine,
  Plus,
  Send,
  Ban,
  Trash2,
  Pencil,
  ListChecks,
  Check,
  FileText,
  MessageSquare,
  Sparkles,
  ArrowRight,
  Zap,
} from 'lucide-react';
import {
  api,
  EFFORT_LEVELS,
  type BreakdownResult,
  type PlanFile,
  type PlanMessage,
  type PlanQuestion,
  type PlanSession,
  type PlanSessionDetail,
  type ProjectDetail,
  type ProposedTask,
  type RunEvent,
} from '../api';
import { AttachmentPicker } from '../components/Attachments';
import { useLiveEvent } from '../live';
import { useDraft, useModels, usePlanSessions } from '../hooks';
import {
  Button,
  EmptyState,
  Input,
  MarkdownView,
  Select,
  Spinner,
  StatusDot,
  Textarea,
  ViewModeToggle,
  type ViewMode,
  timeAgo,
  toastError,
} from '../ui';
import { MentionTextarea } from '../components/DocMention';
import { BreakdownModal } from './planMode/BreakdownModal';

// Whiteboard: throw a rough idea at Friday, get a plan back. The agent reads the
// repos, makes the calls it can, writes the plan as documents, and asks only the
// few questions that are yours to answer - each with a recommended answer, so the
// common case is one click. When the plan holds up, it becomes tickets.
//
// Layout: the plan (documents) and the discussion sit side by side, so a decision
// made in the conversation is visible in the plan the moment it lands.

export default function PlanMode() {
  const project = useOutletContext<ProjectDetail>();
  const [params, setParams] = useSearchParams();

  const { data: sessions, isLoading } = usePlanSessions(project.project.id);

  const selectedId = params.get('session') ? Number(params.get('session')) : null;
  const select = (id: number | null) => {
    if (id == null) params.delete('session');
    else params.set('session', String(id));
    setParams(params, { replace: false });
  };

  return (
    <div className="flex-1 min-h-0 flex">
      {/* The list is a desktop sidebar; on phones the start screen carries it. */}
      <div className="w-60 shrink-0 border-r border-bord flex-col max-lg:hidden flex">
        <div className="h-12 shrink-0 flex items-center px-3 border-b border-bord">
          <Button
            size="sm"
            variant={selectedId ? 'primary' : 'default'}
            className="w-full"
            onClick={() => select(null)}
          >
            <Plus size={14} /> New whiteboard
          </Button>
        </div>
        <SessionList sessions={sessions} isLoading={isLoading} selectedId={selectedId} onSelect={select} />
      </div>

      <div className="flex-1 min-h-0 flex flex-col">
        {selectedId ? (
          <>
            <button
              onClick={() => select(null)}
              className="lg:hidden shrink-0 flex items-center gap-1.5 px-3.5 h-9 text-[12.5px] text-muted hover:text-ink border-b border-bord"
            >
              ← All whiteboards
            </button>
            <SessionPanel key={selectedId} sessionId={selectedId} project={project} />
          </>
        ) : (
          <StartPanel
            project={project}
            onCreated={select}
            recent={
              <div className="lg:hidden">
                <SessionList sessions={sessions} isLoading={isLoading} selectedId={null} onSelect={select} />
              </div>
            }
          />
        )}
      </div>
    </div>
  );
}

function SessionList({
  sessions,
  isLoading,
  selectedId,
  onSelect,
}: {
  sessions: PlanSession[] | undefined;
  isLoading: boolean;
  selectedId: number | null;
  onSelect: (id: number) => void;
}) {
  return (
    <div className="flex-1 overflow-y-auto py-1.5">
      {isLoading && (
        <div className="flex justify-center py-6">
          <Spinner />
        </div>
      )}
      {sessions?.length === 0 && (
        <div className="px-3.5 py-4 text-[12.5px] text-faint">Nothing on the whiteboard yet.</div>
      )}
      {sessions?.map(s => (
        <button
          key={s.id}
          onClick={() => onSelect(s.id)}
          className={`flex items-center gap-2 w-full px-3.5 h-10 text-left transition-colors ${
            selectedId === s.id ? 'bg-accent-soft text-accent' : 'text-ink hover:bg-panel2'
          }`}
        >
          <StatusDot status={s.status === 'error' ? 'failed' : s.status} />
          <span className="text-[13px] truncate flex-1">{s.name}</span>
          <span className="text-[11px] text-faint shrink-0">{timeAgo(s.updated_at)}</span>
        </button>
      ))}
    </div>
  );
}

// ---------- start ----------

// One box. Typing the idea and pressing Enter creates the session and sends it as
// the first message; Friday names the whiteboard itself from the reply. Model and
// effort are there for whoever wants them and otherwise stay out of the way.
export function StartPanel({
  project,
  onCreated,
  recent,
}: {
  project: ProjectDetail;
  onCreated: (id: number) => void;
  recent?: React.ReactNode;
}) {
  const qc = useQueryClient();
  const { models } = useModels();
  const [text, setText, clearText] = useDraft(`plan-start:${project.project.id}`);
  const [model, setModel] = useState('sonnet');
  const [effort, setEffort] = useState('medium');
  const [busy, setBusy] = useState(false);

  const start = async () => {
    const prompt = text.trim();
    if (!prompt || busy) return;
    setBusy(true);
    try {
      const session = await api.post<PlanSession>(`/api/projects/${project.project.id}/plan/sessions`, {
        model,
        effort,
      });
      void qc.invalidateQueries({ queryKey: ['plan-sessions', project.project.id] });
      clearText();
      try {
        await api.post(`/api/plan/sessions/${session.id}/messages`, { text: prompt });
      } catch (err) {
        toastError(err);
      }
      onCreated(session.id);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <div className="max-w-[720px] mx-auto px-5 pt-[8vh] max-lg:pt-8 pb-8">
        <div className="flex items-center gap-2.5 mb-2">
          <span className="inline-flex items-center justify-center size-8 rounded-xl bg-accent-soft text-accent">
            <PenLine size={16} />
          </span>
          <h2 className="font-display text-[24px] max-sm:text-[20px] font-bold text-ink-strong tracking-tight">
            What do you want to build?
          </h2>
        </div>
        <p className="text-[13.5px] text-muted leading-relaxed mb-5 max-w-[560px]">
          Throw a rough idea here. Friday reads your repos, makes the calls it can, writes the plan, and asks you only
          what it cannot decide - with a recommended answer each time. When it holds up, it becomes tasks.
        </p>

        <div className="bg-panel border border-bord rounded-2xl shadow-[var(--shadow-sm)] focus-within:border-accent/60 transition-colors">
          <MentionTextarea
            autoFocus
            rows={5}
            value={text}
            onValueChange={setText}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void start();
              }
            }}
            placeholder={`Rework how workflows are edited so a stage can be reordered by drag... (Enter to start, Shift+Enter for a new line)`}
            className="border-0! ring-0! outline-none! bg-transparent! shadow-none! focus:border-0! focus-visible:ring-0! text-[14px] leading-relaxed resize-none px-4 pt-3.5"
            disabled={busy}
          />
          <div className="flex items-center gap-2 px-3 pb-3 max-sm:flex-wrap">
            <ConnectedTools projectId={project.project.id} />
            <Select
              value={effort}
              onChange={e => setEffort(e.target.value)}
              disabled={busy}
              aria-label="Effort"
              className="h-8! text-[12px]"
            >
              {EFFORT_LEVELS.map(l => (
                <option key={l.value} value={l.value}>
                  {l.label} effort
                </option>
              ))}
            </Select>
            <Select
              value={model}
              onChange={e => setModel(e.target.value)}
              disabled={busy}
              aria-label="Model"
              className="h-8! text-[12px]"
            >
              {models.map(m => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </Select>
            <span className="text-[11.5px] text-faint max-sm:hidden flex-1 min-w-0 truncate">
              {EFFORT_LEVELS.find(l => l.value === effort)?.hint}
            </span>
            <Button
              variant="primary"
              className="shrink-0 ml-auto"
              onClick={() => void start()}
              disabled={busy || !text.trim()}
            >
              {busy ? <Spinner className="w-3.5! h-3.5!" /> : <Sparkles size={14} />} Think it through
            </Button>
          </div>
        </div>

        {recent && (
          <div className="mt-8">
            <div className="text-[11.5px] font-semibold uppercase tracking-wide text-faint mb-1.5 px-1">Recent</div>
            <div className="bg-panel border border-bord rounded-xl overflow-hidden">{recent}</div>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- session panel ----------

type MobileTab = 'discussion' | 'plan';

export function SessionPanel({ sessionId, project }: { sessionId: number; project: ProjectDetail }) {
  const qc = useQueryClient();
  const { models } = useModels();
  const [mobileTab, setMobileTab] = useState<MobileTab>('discussion');
  const [input, setInput] = useState('');
  // Which answer is picked for which question of one specific reply. Keyed by that
  // reply's id so picks cannot leak onto the next round of questions.
  const [picks, setPicks] = useState<{ messageId: number; byQuestion: Record<number, string> }>({
    messageId: 0,
    byQuestion: {},
  });
  const [liveEvents, setLiveEvents] = useState<RunEvent[]>([]);
  const [editingName, setEditingName] = useState(false);
  const [name, setName] = useState('');
  // intent is how the person asked (docs/autopilot-plan.md, Chunk G1): a plain
  // breakdown, or "Develop this feature" - the same review dialog either way.
  const [breakdown, setBreakdown] = useState<{ tasks: ProposedTask[]; intent: 'breakdown' | 'develop' } | null>(null);
  const [breakingDown, setBreakingDown] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  const { data } = useQuery<PlanSessionDetail>({
    queryKey: ['plan-session', sessionId],
    queryFn: () => api.get(`/api/plan/sessions/${sessionId}`),
  });

  useEffect(() => {
    if (data?.session.name) setName(data.session.name);
  }, [data?.session.name]);

  // Follow the turn in flight. The stream only carries events from now on, so seed
  // from the stored transcript too, or a reload or tab switch mid-turn would show an
  // empty bubble until the next tool call. The transcript spans every turn of the
  // session, so only what follows the last turn_start belongs to the turn in flight.
  useEffect(() => {
    if (data?.session.status !== 'running') {
      setLiveEvents([]);
      return;
    }
    let alive = true;
    api
      .get<RunEvent[]>(`/api/plan/sessions/${sessionId}/events`)
      .then(all => {
        if (!alive) return;
        const start = all.map(e => e.type).lastIndexOf('turn_start');
        const turn = start < 0 ? [] : all.slice(start + 1);
        const lastTs = turn.at(-1)?.ts ?? '';
        setLiveEvents(prev => [...turn, ...prev.filter(e => (e.ts ?? '') > lastTs)]);
      })
      .catch(() => {});

    return () => {
      alive = false;
    };
  }, [sessionId, data?.session.status]);

  useLiveEvent(
    'plan_event',
    m => setLiveEvents(prev => [...prev, m.event]),
    m => data?.session.status === 'running' && m.session_id === sessionId,
  );

  useEffect(() => {
    const box = boxRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [data?.messages, liveEvents]);

  const messages = data?.messages ?? [];
  const busy = data?.session.status === 'running';
  // Only the reply still awaiting an answer offers its options: an earlier round was
  // already answered, and a turn in flight cannot be answered until it lands.
  const last = messages.at(-1);
  const answering: PlanMessage | null = !busy && last?.role === 'assistant' && last.questions?.length ? last : null;
  const ready = !busy && last?.role === 'assistant' && last.ready && !answering;

  // A new round of questions starts with the recommendations already picked: the
  // common case is agreeing, and agreeing should be one click, not one per question.
  useEffect(() => {
    if (!answering || picks.messageId === answering.id) return;
    const byQuestion: Record<number, string> = {};
    answering.questions.forEach((q, i) => {
      if (q.recommended != null && q.options[q.recommended]) byQuestion[i] = q.options[q.recommended];
    });
    setPicks({ messageId: answering.id, byQuestion });
  }, [answering, picks.messageId]);

  if (!data)
    return (
      <div className="flex-1 flex items-center justify-center">
        <Spinner />
      </div>
    );
  const { session, files } = data;
  const canBreakDown = messages.some(m => m.role === 'assistant');

  const picked = picks.messageId === answering?.id ? picks.byQuestion : {};
  const pickedCount = Object.keys(picked).length;
  const allRecommended =
    !!answering && answering.questions.every((q, i) => q.recommended == null || picked[i] === q.options[q.recommended]);

  // Single-select per question, and picking the same option again clears it - the
  // questions the teammate has nothing to say about are meant to be left blank.
  const pickOption = (index: number, option: string) => {
    if (!answering) return;
    setPicks({
      messageId: answering.id,
      byQuestion:
        picked[index] === option
          ? Object.fromEntries(Object.entries(picked).filter(([k]) => Number(k) !== index))
          : { ...picked, [index]: option },
    });
  };

  const setCustomAnswer = (index: number, text: string) => {
    if (!answering) return;
    const byQuestion = { ...picked };
    if (text.trim()) byQuestion[index] = text;
    else delete byQuestion[index];
    setPicks({ messageId: answering.id, byQuestion });
  };

  const saveName = async () => {
    setEditingName(false);
    if (name.trim() && name !== session.name) {
      try {
        await api.patch(`/api/plan/sessions/${sessionId}`, { name: name.trim() });
        void qc.invalidateQueries();
      } catch (err) {
        toastError(err);
        setName(session.name);
      }
    } else setName(session.name);
  };

  const patchSettings = async (body: Record<string, unknown>) => {
    try {
      await api.patch(`/api/plan/sessions/${sessionId}`, body);
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    }
  };

  // Picked answers and typed text are one message, not one turn each.
  const send = async (overrideText?: string) => {
    const draft = overrideText ?? input.trim();
    const answers =
      overrideText !== undefined
        ? []
        : Object.entries(picked)
            .sort(([a], [b]) => Number(a) - Number(b))
            .map(([index, option]) => `${Number(index) + 1}. ${option}`);
    const text = [...answers, draft].filter(Boolean).join('\n');
    // While a reply is running, only a live turn accepts a message - anything else
    // busy (a reattached-after-restart tail, a breakdown) is refused server-side
    // anyway, but there is no point making that round trip.
    if (!text || (busy && !session.live)) return;
    setInput('');
    setPicks({ messageId: 0, byQuestion: {} });
    setMobileTab('discussion');
    try {
      await api.post(`/api/plan/sessions/${sessionId}/messages`, { text });
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
      if (overrideText === undefined) setInput(draft);
      if (answering && pickedCount) setPicks({ messageId: answering.id, byQuestion: picked });
    }
  };

  const acceptRecommendations = () => {
    if (!answering) return;
    const lines = answering.questions
      .map((q, i) => (q.recommended != null && q.options[q.recommended] ? `${i + 1}. ${q.options[q.recommended]}` : ''))
      .filter(Boolean);
    void send([...lines, 'Go with your recommendations.'].join('\n'));
  };

  const cancel = async () => {
    try {
      await api.post(`/api/plan/sessions/${sessionId}/cancel`);
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    }
  };

  const remove = async () => {
    if (!confirm(`Delete "${session.name}"? This cannot be undone.`)) return;
    try {
      await api.del(`/api/plan/sessions/${sessionId}`);
      void qc.invalidateQueries({ queryKey: ['plan-sessions', project.project.id] });
    } catch (err) {
      toastError(err);
    }
  };

  const proposeBreakdown = async (intent: 'breakdown' | 'develop' = 'breakdown') => {
    setBreakingDown(true);
    try {
      const res = await api.post<BreakdownResult>(`/api/plan/sessions/${sessionId}/breakdown`);
      setBreakdown({ tasks: res.tasks, intent });
    } catch (err) {
      toastError(err);
    } finally {
      setBreakingDown(false);
      void qc.invalidateQueries();
    }
  };

  return (
    <>
      <div className="h-12 shrink-0 border-b border-bord flex items-center gap-2 px-4 max-sm:px-3">
        {editingName ? (
          <Input
            autoFocus
            value={name}
            onChange={e => setName(e.target.value)}
            onBlur={() => void saveName()}
            onKeyDown={e => {
              if (e.key === 'Enter') void saveName();
            }}
            className="h-7! text-[13px] max-w-52"
          />
        ) : (
          <button
            onClick={() => setEditingName(true)}
            className="text-[13.5px] font-semibold text-ink-strong inline-flex items-center gap-1.5 group min-w-0"
          >
            <span className="truncate min-w-0">{session.name}</span>
            <Pencil size={11} className="text-faint opacity-0 group-hover:opacity-100 transition-opacity shrink-0" />
          </button>
        )}
        <span className="text-[11.5px] text-faint shrink-0 max-sm:hidden">${session.cost_usd.toFixed(2)}</span>
        <span className="flex-1" />
        <Select
          value={session.effort}
          onChange={e => void patchSettings({ effort: e.target.value })}
          disabled={busy}
          aria-label="Effort"
          className="h-7! text-[12px] shrink-0 max-sm:hidden"
        >
          {EFFORT_LEVELS.map(l => (
            <option key={l.value} value={l.value}>
              {l.label} effort
            </option>
          ))}
        </Select>
        <Select
          value={session.model}
          onChange={e => void patchSettings({ model: e.target.value })}
          disabled={busy}
          aria-label="Model"
          className="h-7! text-[12px] shrink-0 max-sm:hidden"
        >
          {models.map(m => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </Select>
        <Button
          size="sm"
          variant={ready ? 'primary' : 'default'}
          className="shrink-0"
          onClick={() => void proposeBreakdown()}
          disabled={busy || breakingDown || !canBreakDown}
          title={canBreakDown ? 'Turn this plan into tasks' : 'Let Friday think it through first'}
        >
          {breakingDown ? <Spinner className="w-3.5! h-3.5!" /> : <ListChecks size={13} />}
          <span className="max-sm:hidden">Break down into tasks</span>
        </Button>
        <Button
          size="sm"
          className="shrink-0"
          onClick={() => void proposeBreakdown('develop')}
          disabled={busy || breakingDown || !canBreakDown}
          title={
            canBreakDown ? 'Review the proposed tasks, then run them on Autopilot' : 'Let Friday think it through first'
          }
        >
          <Zap size={13} fill="currentColor" />
          <span className="max-sm:hidden">Develop this feature</span>
        </Button>
        <Button variant="ghost" size="sm" className="shrink-0" onClick={() => void remove()} title="Delete">
          <Trash2 size={13} />
        </Button>
      </div>

      {/* Phones cannot fit both columns: a small switch picks which one shows. */}
      <div className="lg:hidden shrink-0 flex border-b border-bord">
        {(
          [
            ['discussion', 'Discussion', <MessageSquare key="d" size={13} />],
            ['plan', `Plan${files.length ? ` (${files.length})` : ''}`, <FileText key="p" size={13} />],
          ] as const
        ).map(([id, label, icon]) => (
          <button
            key={id}
            onClick={() => setMobileTab(id)}
            aria-pressed={mobileTab === id}
            className={`flex-1 h-9 inline-flex items-center justify-center gap-1.5 text-[12.5px] font-medium border-b-2 -mb-px transition-colors ${
              mobileTab === id ? 'border-accent text-accent' : 'border-transparent text-muted'
            }`}
          >
            {icon} {label}
          </button>
        ))}
      </div>

      <div className="flex-1 min-h-0 flex">
        {/* Discussion */}
        <div className={`flex-1 min-w-0 min-h-0 flex flex-col ${mobileTab === 'plan' ? 'max-lg:hidden' : ''}`}>
          <div ref={boxRef} className="flex-1 min-h-0 overflow-y-auto px-5 max-sm:px-3 py-4 space-y-4">
            {messages.length === 0 && !busy && (
              <div className="text-[13px] text-faint text-center py-10 max-w-md mx-auto leading-relaxed">
                Describe what you want. Friday reads the repos, decides what it can, and comes back with a plan and at
                most a couple of questions.
              </div>
            )}
            {messages.map(m =>
              m.role === 'user' ? (
                <div key={m.id} className="flex flex-col items-end gap-1">
                  <div className="max-w-[80%] rounded-2xl rounded-br-md px-4 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap bg-accent text-accent-fg">
                    {m.content}
                  </div>
                  {m.injected && (
                    <span className="inline-flex items-center gap-1 text-[10.5px] font-medium text-faint">
                      <Zap size={9} /> sent mid-reply
                    </span>
                  )}
                </div>
              ) : (
                <div key={m.id} className="flex gap-2.5">
                  <span className="mt-1 inline-flex items-center justify-center size-6 rounded-full bg-accent-soft text-accent shrink-0">
                    <Sparkles size={12} />
                  </span>
                  <div className="min-w-0 flex-1 space-y-3">
                    <div
                      className={`text-[13.5px] leading-relaxed whitespace-pre-wrap ${/^Error:/.test(m.content) ? 'text-danger' : 'text-ink'}`}
                    >
                      {m.content}
                    </div>
                    {m.id === answering?.id && (
                      <DecisionsCard
                        questions={answering.questions}
                        picked={picked}
                        onPick={pickOption}
                        onCustom={setCustomAnswer}
                        onAccept={acceptRecommendations}
                        allRecommended={allRecommended}
                      />
                    )}
                    {ready && m.id === last?.id && (
                      <div className="rounded-xl border border-ok/40 bg-ok-soft px-4 py-3 flex items-center gap-3 flex-wrap">
                        <Check size={16} className="text-ok shrink-0" />
                        <div className="flex-1 min-w-[180px]">
                          <div className="text-[13px] font-semibold text-ink-strong">This plan is ready</div>
                          <div className="text-[12px] text-muted">Turn it into tasks, or keep refining below.</div>
                        </div>
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => void proposeBreakdown()}
                          disabled={breakingDown}
                        >
                          {breakingDown ? <Spinner className="w-3.5! h-3.5!" /> : <ListChecks size={13} />} Break down
                          into tasks
                        </Button>
                        <Button size="sm" onClick={() => void proposeBreakdown('develop')} disabled={breakingDown}>
                          <Zap size={13} fill="currentColor" /> Develop this feature
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
              ),
            )}
            {busy && (
              <div className="flex gap-2.5">
                <span className="mt-1 inline-flex items-center justify-center size-6 rounded-full bg-accent-soft text-accent shrink-0">
                  <Spinner className="w-3! h-3!" />
                </span>
                <div className="min-w-0 flex-1 rounded-xl px-3.5 py-2.5 bg-panel2 border border-bord text-[12px] font-mono leading-relaxed text-muted space-y-0.5">
                  {liveEvents.length === 0 ? (
                    <span>reading the project...</span>
                  ) : (
                    liveEvents.slice(-12).map((e, i) => <LiveLine key={i} e={e} />)
                  )}
                </div>
              </div>
            )}
          </div>

          {/* A spec as a PDF, or a mockup, is often the clearest way to say what a
              whiteboard is for. Files stay attached to the session, so every turn
              can read them, not just the one they arrived on. */}
          <div className="shrink-0 border-t border-bord px-3 pt-3 assistant-gutter">
            <AttachmentPicker target={{ ownerKind: 'plan_session', ownerId: session.id }} compact label="Attach" />
          </div>
          {/* assistant-gutter keeps Send clear of the assistant orb in the corner. */}
          <div className="shrink-0 border-t-0 p-3 flex gap-2 items-end assistant-gutter">
            <MentionTextarea
              rows={2}
              value={input}
              onValueChange={setInput}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
              placeholder={
                busy
                  ? session.live
                    ? 'Add to the reply in progress... (Enter to send)'
                    : 'This reply survived a restart and can no longer be interrupted - wait for it or cancel it.'
                  : answering
                    ? 'Anything the options miss? (Enter to send)'
                    : 'Change something, add a constraint, or push back... (Enter to send, Shift+Enter for a new line)'
              }
              wrapperClassName="relative flex-1"
              className="resize-none"
              disabled={busy && !session.live}
            />
            {busy && (
              <Button variant="danger" onClick={() => void cancel()}>
                <Ban size={14} /> Stop
              </Button>
            )}
            {(!busy || session.live) && (
              <Button variant="primary" onClick={() => void send()} disabled={!input.trim() && !pickedCount}>
                <Send size={14} /> {pickedCount ? `Send ${pickedCount} answer${pickedCount === 1 ? '' : 's'}` : 'Send'}
              </Button>
            )}
          </div>
        </div>

        {/* Plan */}
        <div
          className={`w-[46%] max-w-[620px] shrink-0 border-l border-bord min-h-0 flex flex-col max-lg:w-full max-lg:max-w-none max-lg:border-l-0 ${mobileTab === 'plan' ? '' : 'max-lg:hidden'}`}
        >
          <FilesPanel files={files} busy={!!busy} />
        </div>
      </div>

      {breakdown && (
        <BreakdownModal
          tasks={breakdown.tasks}
          intent={breakdown.intent}
          project={project}
          sessionId={sessionId}
          sessionName={session.name}
          onClose={() => setBreakdown(null)}
        />
      )}
    </>
  );
}

// ---------- plan documents ----------

// The plan as it stands: a row of document pills and the selected one rendered
// through the same preview/raw toggle a task spec uses.
function FilesPanel({ files, busy }: { files: PlanFile[]; busy: boolean }) {
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [mode, setMode] = useState<ViewMode>('preview');

  useEffect(() => {
    if (!files.length) {
      setSelectedId(null);
      return;
    }
    setSelectedId(prev => (prev != null && files.some(f => f.id === prev) ? prev : files[0].id));
  }, [files]);

  if (!files.length) {
    return (
      <EmptyState icon={<FileText size={26} />} title={busy ? 'Friday is writing the plan' : 'No plan yet'}>
        {busy
          ? 'The documents appear here as soon as the first reply lands.'
          : 'The plan shows up here, as documents Friday keeps up to date while you talk.'}
      </EmptyState>
    );
  }

  const selected = files.find(f => f.id === selectedId) ?? files[0];

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="shrink-0 flex items-center gap-1.5 px-3 h-11 border-b border-bord overflow-x-auto overflow-y-hidden">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-faint shrink-0 mr-1">Plan</span>
        {files.map(f => (
          <button
            key={f.id}
            onClick={() => setSelectedId(f.id)}
            className={`shrink-0 rounded-full px-2.5 h-6.5 text-[12px] font-medium transition-colors ${
              selected.id === f.id ? 'bg-accent text-accent-fg' : 'text-muted hover:text-ink hover:bg-panel2'
            }`}
          >
            {f.name}
          </button>
        ))}
        <span className="flex-1" />
        <ViewModeToggle mode={mode} onChange={setMode} label="Document view mode" />
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto px-5 max-sm:px-3 py-4">
        <div className="text-[11.5px] text-faint mb-2">updated {timeAgo(selected.updated_at)}</div>
        <MarkdownView text={selected.content} mode={mode} />
      </div>
    </div>
  );
}

// ---------- decisions ----------

// The few things Friday could not decide, each with its recommendation already
// picked. Agreeing is one click; disagreeing is one chip or one line of text.
function DecisionsCard({
  questions,
  picked,
  onPick,
  onCustom,
  onAccept,
  allRecommended,
}: {
  questions: PlanQuestion[];
  picked: Record<number, string>;
  onPick: (index: number, option: string) => void;
  onCustom: (index: number, text: string) => void;
  onAccept: () => void;
  allRecommended: boolean;
}) {
  const n = questions.length;
  return (
    <div className="rounded-xl border border-accent/40 bg-panel px-4 py-3.5 space-y-3.5 shadow-[var(--shadow-sm)]">
      <div className="flex items-center gap-2">
        <span className="text-[13px] font-semibold text-ink-strong">
          {n === 1 ? 'One thing is your call' : `${n} things are your call`}
        </span>
        <span className="text-[12px] text-faint">Friday's recommendation is preselected</span>
      </div>
      {questions.map((q, i) => {
        const custom = picked[i] && !q.options.includes(picked[i]) ? picked[i] : '';
        const rec = q.recommended != null ? q.options[q.recommended] : null;
        return (
          <div key={i} className="space-y-1.5">
            <div className="text-[13px] text-ink leading-snug">
              {i + 1}. {q.question}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {q.options.map(o => (
                <button
                  key={o}
                  onClick={() => onPick(i, o)}
                  aria-pressed={picked[i] === o}
                  className={`rounded-full border px-3 py-1 text-[12.5px] text-left leading-snug transition-colors inline-flex items-center gap-1.5 ${
                    picked[i] === o
                      ? 'bg-accent border-accent text-accent-fg'
                      : o === rec
                        ? 'border-accent/60 text-ink hover:bg-accent-soft'
                        : 'border-bord2 text-ink hover:border-accent/60 hover:bg-panel2'
                  }`}
                >
                  {o === rec && <Sparkles size={11} className="shrink-0" />}
                  {o}
                </button>
              ))}
            </div>
            {rec && q.why && (
              <div className="text-[12px] text-muted leading-snug">
                <span className="text-accent font-medium">Recommended: {rec}</span> - {q.why}
              </div>
            )}
            <Textarea
              rows={1}
              value={custom}
              onChange={e => onCustom(i, e.target.value)}
              placeholder="Or write your own answer"
              aria-label={`Your own answer to question ${i + 1}`}
              className="text-[12.5px] max-w-sm resize-y"
            />
          </div>
        );
      })}
      <div className="flex items-center gap-2 pt-1 flex-wrap">
        <Button variant="primary" size="sm" onClick={onAccept} disabled={!questions.some(q => q.recommended != null)}>
          <Check size={13} /> Go with the recommendations
        </Button>
        <span className="text-[12px] text-faint">
          {allRecommended ? 'or change an answer above and press Send' : 'or press Send below to send your picks'}{' '}
          <ArrowRight size={11} className="inline" />
        </span>
      </div>
    </div>
  );
}

function LiveLine({ e }: { e: RunEvent }) {
  switch (e.type) {
    case 'text':
      return <div className="whitespace-pre-wrap text-ink/90">{e.text}</div>;
    case 'tool':
      return (
        <div className="text-accent">
          &gt; {e.name} <span className="text-muted">{e.detail}</span>
        </div>
      );
    case 'tool_error':
      return <div className="text-danger whitespace-pre-wrap">tool error: {e.text}</div>;
    case 'human':
      return (
        <div className="text-accent whitespace-pre-wrap">
          you (mid-reply): <span className="text-ink/90">{e.text}</span>
        </div>
      );
    default:
      return null;
  }
}

// ---------- breakdown review ----------

// Split into its own file so pages/docs can reuse it for a plan document's
// breakdown, not only the whiteboard's own (docs/workflow-simplification-plan.md,
// Phase 4). Re-exported here so `import { BreakdownModal } from './PlanMode'`
// keeps working.
export { BreakdownModal } from './planMode/BreakdownModal';
