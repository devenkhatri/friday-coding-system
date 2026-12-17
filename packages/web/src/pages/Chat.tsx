import { useEffect, useRef, useState } from 'react';
import { useOutletContext, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageCircle, Plus, Send, Ban, Trash2, Pencil, X } from 'lucide-react';
import {
  api,
  EFFORT_LEVELS,
  PERMISSION_MODES,
  type ChatSession,
  type ChatSessionDetail,
  type ProjectDetail,
  type RunEvent,
} from '../api';
import { useLiveEvent } from '../live';
import { useModels } from '../hooks';
import {
  Badge,
  Button,
  EmptyState,
  Field,
  Input,
  MarkdownView,
  Modal,
  Select,
  Spinner,
  StatusDot,
  toastError,
} from '../ui';
import { MentionTextarea } from '../components/DocMention';

const modeHint = (value: string): string => PERMISSION_MODES.find(m => m.value === value)?.hint ?? '';

// The transcript event types the live view has something to say about; the rest
// (turn_start, init, result, raw) are bookkeeping the panel reads but never prints.
const RENDERED_EVENTS = ['text', 'tool', 'tool_error'];

// What the agent is doing right now, in one line, read backwards from the stream:
// the tool it just reached for, otherwise whether it is writing or still thinking.
function activityLabel(events: RunEvent[]): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === 'tool') return [e.name, e.detail].filter(Boolean).join(' ');
    if (e.type === 'tool_error') return 'recovering from a tool error';
    if (e.type === 'text') return 'writing a reply';
  }
  return 'thinking';
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const s = total % 60,
    m = Math.floor(total / 60) % 60,
    h = Math.floor(total / 3600);
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

export default function Chat() {
  const project = useOutletContext<ProjectDetail>();
  const [params, setParams] = useSearchParams();
  const [newOpen, setNewOpen] = useState(false);

  const { data: sessions, isLoading } = useQuery<ChatSession[]>({
    queryKey: ['chat-sessions', project.project.id],
    queryFn: () => api.get(`/api/projects/${project.project.id}/chat/sessions`),
  });

  const selectedId = params.get('session') ? Number(params.get('session')) : null;
  const select = (id: number) => {
    params.set('session', String(id));
    setParams(params, { replace: false });
  };

  return (
    <div className="flex-1 min-h-0 flex">
      {/* On phones the list and the conversation take turns at full width. */}
      <div
        className={`w-64 shrink-0 border-r border-bord flex-col max-lg:w-full max-lg:border-r-0 ${selectedId ? 'max-lg:hidden' : ''} flex`}
      >
        <div className="h-12 shrink-0 flex items-center px-3 border-b border-bord">
          <Button size="sm" variant="primary" className="w-full" onClick={() => setNewOpen(true)}>
            <Plus size={14} /> New chat
          </Button>
        </div>
        <div data-assistant-scroll="Chats" className="flex-1 overflow-y-auto py-1.5">
          {isLoading && (
            <div className="flex justify-center py-6">
              <Spinner />
            </div>
          )}
          {sessions?.length === 0 && <div className="px-3.5 py-4 text-[12.5px] text-faint">No chats yet.</div>}
          {sessions?.map(s => (
            <button
              key={s.id}
              onClick={() => select(s.id)}
              className={`flex items-center gap-2 w-full px-3.5 h-10 text-left transition-colors ${
                selectedId === s.id ? 'bg-accent-soft text-accent' : 'text-ink hover:bg-panel2'
              }`}
            >
              <StatusDot status={s.status === 'error' ? 'failed' : s.status} />
              <span className="text-[13px] truncate flex-1">{s.name}</span>
            </button>
          ))}
        </div>
      </div>

      <div className={`flex-1 min-h-0 flex-col ${selectedId ? 'flex' : 'max-lg:hidden flex'}`}>
        {selectedId ? (
          <>
            <button
              onClick={() => {
                params.delete('session');
                setParams(params, { replace: false });
              }}
              className="lg:hidden shrink-0 flex items-center gap-1.5 px-3.5 h-9 text-[12.5px] text-muted hover:text-ink border-b border-bord"
            >
              ← All chats
            </button>
            <SessionPanel key={selectedId} sessionId={selectedId} project={project} />
          </>
        ) : (
          <EmptyState icon={<MessageCircle size={32} />} title="No chat selected">
            Start a new chat to talk directly with Claude inside this project's folder - full terminal access to every
            repo in the project, gated by the permission level you choose.
          </EmptyState>
        )}
      </div>

      <NewChatModal
        open={newOpen}
        onClose={() => setNewOpen(false)}
        project={project}
        onCreated={id => {
          select(id);
          setNewOpen(false);
        }}
      />
    </div>
  );
}

// ---------- new chat ----------

function NewChatModal({
  open,
  onClose,
  project,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  project: ProjectDetail;
  onCreated: (id: number) => void;
}) {
  const qc = useQueryClient();
  const { models } = useModels();
  const [name, setName] = useState('');
  const [model, setModel] = useState('sonnet');
  const [permissionMode, setPermissionMode] = useState('default');
  const [effort, setEffort] = useState('medium');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setName('');
      setModel('sonnet');
      setPermissionMode('default');
      setEffort('medium');
    }
  }, [open]);

  const create = async () => {
    setBusy(true);
    try {
      const session = await api.post<ChatSession>(`/api/projects/${project.project.id}/chat/sessions`, {
        name: name.trim(),
        model,
        permission_mode: permissionMode,
        effort,
      });
      void qc.invalidateQueries({ queryKey: ['chat-sessions', project.project.id] });
      onCreated(session.id);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="New chat" width={440}>
      <div className="space-y-3.5">
        <Field label="Name" hint="Optional - defaults to your first message">
          <Input value={name} onChange={e => setName(e.target.value)} placeholder="New chat" />
        </Field>
        <div className="flex gap-3">
          <Field label="Model">
            <Select className="w-full" value={model} onChange={e => setModel(e.target.value)}>
              {models.map(m => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Effort" hint="How hard it thinks per reply">
            <Select className="w-full" value={effort} onChange={e => setEffort(e.target.value)}>
              {EFFORT_LEVELS.map(l => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <Field label="Mode" hint={modeHint(permissionMode)}>
          <div className="flex gap-1.5">
            {PERMISSION_MODES.map(m => (
              <Button
                key={m.value}
                size="sm"
                className="flex-1"
                variant={permissionMode === m.value ? 'primary' : 'default'}
                onClick={() => setPermissionMode(m.value)}
              >
                {m.label}
              </Button>
            ))}
          </div>
        </Field>
        <p className="text-[12px] text-faint leading-relaxed">
          The chat runs in this project's folder, so it can reach every repo in the project.
        </p>
        <div className="flex justify-end gap-2 pt-1">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => void create()} disabled={busy}>
            Start chat
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ---------- session panel ----------

export function SessionPanel({ sessionId, project }: { sessionId: number; project: ProjectDetail }) {
  const qc = useQueryClient();
  const { models } = useModels();
  const [input, setInput] = useState('');
  const [liveEvents, setLiveEvents] = useState<RunEvent[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [editingName, setEditingName] = useState(false);
  const [name, setName] = useState('');
  const boxRef = useRef<HTMLDivElement>(null);

  const { data } = useQuery<ChatSessionDetail>({
    queryKey: ['chat-session', sessionId],
    queryFn: () => api.get(`/api/chat/sessions/${sessionId}`),
  });
  const busy = data?.session.status === 'running';

  useEffect(() => {
    if (data?.session.name) setName(data.session.name);
  }, [data?.session.name]);

  // Follow the turn in flight. The stream only carries events from now on, so seed
  // from the stored transcript too, or a reload or tab switch mid-turn would show an
  // empty bubble until the next tool call. The transcript spans every turn of the
  // session, so only the last turn_start and what follows it belong to the turn in
  // flight - that marker is kept because it carries the time the turn started.
  useEffect(() => {
    if (!busy) {
      setLiveEvents([]);
      return;
    }
    let alive = true;
    api
      .get<RunEvent[]>(`/api/chat/sessions/${sessionId}/events`)
      .then(all => {
        if (!alive) return;
        const start = all.map(e => e.type).lastIndexOf('turn_start');
        const turn = start < 0 ? [] : all.slice(start);
        // Events the stream delivered while this fetch was in flight are in both lists;
        // keep the stream's copy only for what the transcript read was too early to see.
        const lastTs = turn.at(-1)?.ts ?? '';
        setLiveEvents(prev => [...turn, ...prev.filter(e => (e.ts ?? '') > lastTs)]);
      })
      .catch(() => {});

    return () => {
      alive = false;
    };
  }, [sessionId, busy]);

  useLiveEvent(
    'chat_event',
    m => setLiveEvents(prev => [...prev, m.event]),
    m => busy && m.session_id === sessionId,
  );

  // Elapsed time is the one thing on screen no event pushes, so it needs its own tick.
  useEffect(() => {
    if (!busy) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [busy]);

  useEffect(() => {
    const box = boxRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [data?.messages, data?.queued, liveEvents]);

  if (!data)
    return (
      <div className="flex-1 flex items-center justify-center">
        <Spinner />
      </div>
    );
  const { session, messages, queued } = data;

  // A queued message dispatches the instant the previous turn lands, and the session
  // never leaves 'running' in between, so the stream can hold more than one turn.
  // Everything on screen describes the last one.
  const turnStart = liveEvents.map(e => e.type).lastIndexOf('turn_start');
  const turnEvents = turnStart < 0 ? liveEvents : liveEvents.slice(turnStart);
  const startedAt = turnStart < 0 ? null : liveEvents[turnStart].ts;
  const liveLines = turnEvents.filter(e => RENDERED_EVENTS.includes(e.type));

  const saveName = async () => {
    setEditingName(false);
    if (name.trim() && name !== session.name) {
      try {
        await api.patch(`/api/chat/sessions/${sessionId}`, { name: name.trim() });
        void qc.invalidateQueries();
      } catch (err) {
        toastError(err);
        setName(session.name);
      }
    } else setName(session.name);
  };

  const patchSettings = async (body: Record<string, unknown>) => {
    try {
      await api.patch(`/api/chat/sessions/${sessionId}`, body);
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    }
  };

  // Sending is never blocked by a reply in flight: the server queues what it cannot
  // start yet, so the box empties immediately either way.
  const send = async () => {
    const text = input.trim();
    if (!text) return;
    setInput('');
    try {
      await api.post(`/api/chat/sessions/${sessionId}/messages`, { text });
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
      setInput(text);
    }
  };

  const cancel = async () => {
    try {
      await api.post(`/api/chat/sessions/${sessionId}/cancel`);
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    }
  };

  // Unlike Cancel, this stops the current tool cleanly and carries the box's text
  // straight into the next turn on the same session, instead of discarding it.
  const redirect = async () => {
    const text = input.trim();
    if (!text) return;
    if (!confirm(`Stop the current reply (${activityLabel(turnEvents)}) and send this message instead?`)) return;
    setInput('');
    try {
      await api.post(`/api/chat/sessions/${sessionId}/redirect`, { text });
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
      setInput(text);
    }
  };

  const unqueue = async (queueId: number) => {
    try {
      await api.del(`/api/chat/sessions/${sessionId}/queue/${queueId}`);
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    }
  };

  const remove = async () => {
    if (!confirm(`Delete chat "${session.name}"? This cannot be undone.`)) return;
    try {
      await api.del(`/api/chat/sessions/${sessionId}`);
      void qc.invalidateQueries({ queryKey: ['chat-sessions', project.project.id] });
    } catch (err) {
      toastError(err);
    }
  };

  return (
    <>
      <div className="h-12 shrink-0 border-b border-bord flex items-center gap-2 px-4">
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
            className="text-[13.5px] font-semibold text-ink-strong inline-flex items-center gap-1.5 group"
          >
            {session.name}
            <Pencil size={11} className="text-faint opacity-0 group-hover:opacity-100 transition-opacity" />
          </button>
        )}
        <Badge>{project.repos.length === 1 ? '1 repo' : `${project.repos.length} repos`}</Badge>
        <span className="flex-1" />
        <Select
          value={session.model}
          onChange={e => void patchSettings({ model: e.target.value })}
          disabled={busy}
          aria-label="Model"
          className="h-7! text-[12px] max-sm:hidden"
        >
          {models.map(m => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </Select>
        <Select
          value={session.effort || 'medium'}
          onChange={e => void patchSettings({ effort: e.target.value })}
          disabled={busy}
          aria-label="Effort: how hard it thinks per reply"
          className="h-7! text-[12px] max-sm:hidden"
        >
          {EFFORT_LEVELS.map(l => (
            <option key={l.value} value={l.value}>
              {l.label} effort
            </option>
          ))}
        </Select>
        <Select
          value={session.permission_mode}
          onChange={e => void patchSettings({ permission_mode: e.target.value })}
          disabled={busy}
          aria-label="Mode: what the agent may do on its own"
          className="h-7! text-[12px]"
        >
          {PERMISSION_MODES.map(m => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </Select>
        <span className="text-[12px] text-faint">${session.cost_usd.toFixed(3)}</span>
        <Button variant="ghost" size="sm" onClick={() => void remove()}>
          <Trash2 size={13} />
        </Button>
      </div>

      <div ref={boxRef} data-assistant-scroll="Chat" className="flex-1 min-h-0 overflow-y-auto px-4 py-4 space-y-3">
        {messages.length === 0 && !busy && queued.length === 0 && (
          <div className="text-[13px] text-faint text-center py-10">
            Say hello - this session has full terminal access to the {project.project.name} folder and every repo in it,
            gated by "{session.permission_mode}" permissions.
          </div>
        )}
        {/* The agent writes Markdown - headings, tables, code, bold - so the reply
            is rendered rather than shown as source. What a person types is left
            exactly as typed: their own asterisks and underscores are punctuation,
            not formatting, and a stray backtick should not eat the rest of a line. */}
        {messages.map(m => (
          <div key={m.id} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
            {m.role === 'user' ? (
              <div className="max-w-[78%] flex flex-col items-end gap-1">
                {/* A message written straight into a turn already in flight - two
                    user bubbles in a row are honest, this badges the second one. */}
                {!!m.injected && <Badge>sent mid-reply</Badge>}
                <div className="rounded-2xl px-4 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap bg-accent text-accent-fg">
                  {m.content}
                </div>
              </div>
            ) : (
              <div className="max-w-[86%] min-w-0 rounded-2xl px-4 py-2.5 bg-panel2 border border-bord text-ink">
                <MarkdownView text={m.content} mode="preview" />
              </div>
            )}
          </div>
        ))}
        {busy && (
          <div className="flex justify-start">
            <div className="max-w-[78%] rounded-2xl px-4 py-2.5 bg-panel2 border border-bord text-[12px] font-mono leading-relaxed text-muted space-y-0.5">
              {liveLines.length === 0 ? (
                <span className="inline-flex items-center gap-2">
                  <Spinner /> thinking...
                </span>
              ) : (
                liveLines.map((e, i) => <LiveLine key={i} e={e} />)
              )}
            </div>
          </div>
        )}
        {/* Messages sent while the agent was busy, waiting their turn at the bottom
            of the thread in the order they will run. Each can still be taken back
            until its turn starts. */}
        {queued.map(q => (
          <div key={q.id} className="flex justify-end items-start gap-1.5 group">
            <button
              onClick={() => void unqueue(q.id)}
              title="Remove from the queue"
              aria-label="Remove queued message"
              className="mt-3.5 text-faint hover:text-danger opacity-60 group-hover:opacity-100 transition shrink-0"
            >
              <X size={13} />
            </button>
            <div className="max-w-[78%] rounded-2xl px-4 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap border border-dashed border-accent bg-accent-soft text-accent">
              {q.content}
            </div>
          </div>
        ))}
      </div>

      {/* The working strip: while a turn runs it sits right above the compose box so
          the state of the agent is never more than a glance away, even when the
          thread is scrolled up and the live bubble is off screen. */}
      {busy && (
        <div
          role="status"
          className="shrink-0 border-t border-bord bg-panel2/60 px-3.5 h-8 flex items-center gap-2 text-[12px]"
        >
          <Spinner className="w-3.5! h-3.5!" />
          <span className="text-ink font-medium shrink-0">Working</span>
          <span className="text-muted font-mono truncate min-w-0">{activityLabel(turnEvents)}</span>
          <span className="flex-1" />
          {/* Hidden from the live region: a clock that ticks every second would
              re-announce the whole strip once a second. */}
          {startedAt && (
            <span aria-hidden className="text-faint tabular-nums shrink-0">
              {formatElapsed(now - new Date(startedAt).getTime())}
            </span>
          )}
          {queued.length > 0 && <Badge className="shrink-0">{queued.length} queued</Badge>}
        </div>
      )}

      {/* assistant-gutter keeps Send clear of the assistant orb in the corner. */}
      <div className="shrink-0 border-t border-bord p-3 flex gap-2 items-end assistant-gutter">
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
              ? 'Send another message - it reaches the reply if it can, or queues behind it... (Enter to send)'
              : `Message Claude in ${project.project.name}... (Enter to send, Shift+Enter for a new line)`
          }
          wrapperClassName="relative flex-1"
          className="resize-none"
        />
        {busy && (
          <Button
            onClick={() => void redirect()}
            disabled={!input.trim()}
            title="Stop the current reply and send this message instead"
          >
            Stop and redirect
          </Button>
        )}
        {busy && (
          <Button variant="danger" onClick={() => void cancel()}>
            <Ban size={14} /> Cancel
          </Button>
        )}
        <Button variant="primary" onClick={() => void send()} disabled={!input.trim()}>
          <Send size={14} /> Send
        </Button>
      </div>
    </>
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
    default:
      return null;
  }
}
