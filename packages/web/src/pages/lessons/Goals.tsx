import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Target } from 'lucide-react';
import { api, type AssistantGoal } from '../../api';
import { Button, Input, Select, toastError } from '../../ui';

// What you are working toward over days (docs/cognitive-architecture-plan.md,
// "Goals"). Friday sets and updates these when you tell it, the operator is told
// which ones a job may serve, and you can edit them here: the next action by
// clicking it, pause or finish with the buttons.

const KEY = ['assistant-goals'];
type GoalsData = { goals: AssistantGoal[] };
type GoalPatch = Partial<Pick<AssistantGoal, 'title' | 'priority' | 'deadline' | 'next_action' | 'notes' | 'status'>>;

const PRIORITIES = [
  { value: 1, label: 'P1 - urgent' },
  { value: 2, label: 'P2 - normal' },
  { value: 3, label: 'P3 - later' },
  { value: 4, label: 'P4 - someday' },
];

function GoalRow({ goal: g, onPatch }: { goal: AssistantGoal; onPatch: (patch: GoalPatch) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const done = g.status === 'done';

  // Set once the edit is committed or cancelled, so the blur that follows the
  // input unmounting cannot commit a second time or turn Escape into a save.
  const settled = useRef(false);

  const finish = (commit: boolean, value: string) => {
    if (settled.current) return;
    settled.current = true;
    setEditing(false);
    const next = value.trim();
    if (commit && next !== g.next_action) onPatch({ next_action: next });
  };

  return (
    <div
      className={`flex items-center gap-3 px-3 py-2 border-b border-bord last:border-b-0 ${g.status !== 'active' ? 'opacity-60' : ''}`}
    >
      <span className="text-[11px] font-semibold rounded px-1.5 py-0.5 shrink-0 bg-panel2 border border-bord2 text-muted">
        P{g.priority}
      </span>
      <div className="flex-1 min-w-0">
        <div className={`text-[13px] text-ink-strong break-words ${done ? 'line-through' : ''}`}>
          {g.title}
          {g.status === 'paused' && <span className="ml-2 text-[11.5px] text-faint">paused</span>}
        </div>
        {!done &&
          (editing ? (
            <Input
              autoFocus
              className="h-7 mt-1 text-[12.5px]"
              aria-label={`Next action for ${g.title}`}
              value={draft}
              maxLength={400}
              onChange={e => setDraft(e.target.value)}
              onBlur={e => finish(true, e.currentTarget.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') finish(true, e.currentTarget.value);
                if (e.key === 'Escape') finish(false, '');
              }}
            />
          ) : (
            <button
              className="block text-left text-[12.5px] text-muted hover:text-ink transition-colors"
              aria-label={`Edit next action for ${g.title}`}
              onClick={() => {
                setDraft(g.next_action);
                settled.current = false;
                setEditing(true);
              }}
            >
              {g.next_action ? `Next: ${g.next_action}` : 'Add a next action'}
            </button>
          ))}
      </div>
      {g.deadline && <span className="text-[12px] text-faint shrink-0">by {g.deadline}</span>}
      {!done && (
        <>
          <Button
            size="sm"
            variant="ghost"
            aria-label={`${g.status === 'paused' ? 'Resume' : 'Pause'} ${g.title}`}
            onClick={() => onPatch({ status: g.status === 'paused' ? 'active' : 'paused' })}
          >
            {g.status === 'paused' ? 'Resume' : 'Pause'}
          </Button>
          <Button size="sm" aria-label={`Done: ${g.title}`} onClick={() => onPatch({ status: 'done' })}>
            Done
          </Button>
        </>
      )}
    </div>
  );
}

export function Goals() {
  const qc = useQueryClient();
  const [showDone, setShowDone] = useState(false);
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState('2');
  const [adding, setAdding] = useState(false);
  const { data } = useQuery<GoalsData>({
    queryKey: KEY,
    queryFn: () => api.get('/api/assistant/goals'),
  });

  const all = data?.goals ?? [];
  const open = all.filter(g => g.status !== 'done');
  const doneGoals = all.filter(g => g.status === 'done');
  const shown = showDone ? all : open;

  const patch = async (g: AssistantGoal, body: GoalPatch) => {
    const before = qc.getQueryData<GoalsData>(KEY);
    qc.setQueryData<GoalsData>(KEY, old =>
      old ? { goals: old.goals.map(x => (x.id === g.id ? { ...x, ...body } : x)) } : old,
    );
    try {
      await api.patch(`/api/assistant/goals/${g.id}`, body);
      await qc.invalidateQueries({ queryKey: KEY });
    } catch (err) {
      qc.setQueryData(KEY, before);
      toastError(err);
    }
  };

  const add = async () => {
    const t = title.trim();
    if (!t || adding) return;
    setAdding(true);
    try {
      await api.post('/api/assistant/goals', { title: t, priority: Number(priority) });
      setTitle('');
      await qc.invalidateQueries({ queryKey: KEY });
    } catch (err) {
      toastError(err);
    } finally {
      setAdding(false);
    }
  };

  return (
    <section className="mb-6" aria-label="Goals">
      <div className="flex items-center gap-2 mb-2">
        <Target size={14} className="text-accent" />
        <span className="text-[13px] font-semibold text-ink-strong">Goals</span>
        <span className="text-[12px] text-faint">what you are working toward, which Friday keeps in mind</span>
        <span className="flex-1" />
        {doneGoals.length > 0 && (
          <button
            onClick={() => setShowDone(v => !v)}
            className="text-[12px] text-muted hover:text-ink transition-colors"
          >
            {showDone ? 'Hide done' : 'Show done'}
          </button>
        )}
      </div>

      {shown.length === 0 ? (
        <div className="text-[12.5px] text-faint px-1 mb-2">No goals yet. Tell Friday what you are working toward.</div>
      ) : (
        <div className="bg-panel border border-bord rounded-xl overflow-hidden mb-2">
          {shown.map(g => (
            <GoalRow key={g.id} goal={g} onPatch={body => void patch(g, body)} />
          ))}
        </div>
      )}

      <form
        className="flex items-center gap-2"
        onSubmit={e => {
          e.preventDefault();
          void add();
        }}
      >
        <Input
          value={title}
          onChange={e => setTitle(e.target.value)}
          placeholder="New goal"
          aria-label="New goal"
          maxLength={400}
        />
        <Select
          className="w-40 shrink-0"
          aria-label="Priority"
          value={priority}
          onChange={e => setPriority(e.target.value)}
        >
          {PRIORITIES.map(p => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </Select>
        <Button type="submit" variant="primary" disabled={!title.trim() || adding}>
          Add
        </Button>
      </form>
    </section>
  );
}
