import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Brain } from 'lucide-react';
import { api, type AssistantMemory } from '../../api';
import { Button, Input, toastError } from '../../ui';

// What Friday has remembered about you: facts, preferences, episodes and
// relationships (docs/cognitive-architecture-plan.md, "Assistant memory"). The
// voice assistant and the operator both read these; Forget retires one, and a
// line typed below is kept for good.

const KEY = ['assistant-memories'];
type MemoriesData = { memories: AssistantMemory[] };

const KIND_COLOR: Record<AssistantMemory['kind'], string> = {
  fact: 'var(--accent)',
  preference: 'var(--green)',
  episode: 'var(--yellow)',
  relationship: '#a78bfa',
};

export function Memories() {
  const qc = useQueryClient();
  const [showRetired, setShowRetired] = useState(false);
  const [text, setText] = useState('');
  const [adding, setAdding] = useState(false);
  const { data } = useQuery<MemoriesData>({
    queryKey: KEY,
    queryFn: () => api.get('/api/assistant/memories'),
  });

  const all = data?.memories ?? [];
  const active = all.filter(m => m.status === 'active');
  const retiredCount = all.length - active.length;
  const shown = showRetired ? all : active;

  const forget = async (m: AssistantMemory) => {
    const before = qc.getQueryData<MemoriesData>(KEY);
    qc.setQueryData<MemoriesData>(KEY, old =>
      old ? { memories: old.memories.map(x => (x.id === m.id ? { ...x, status: 'retired' as const } : x)) } : old,
    );
    try {
      await api.del(`/api/assistant/memories/${m.id}`);
    } catch (err) {
      qc.setQueryData(KEY, before);
      toastError(err);
    }
  };

  const add = async () => {
    const said = text.trim();
    if (!said || adding) return;
    setAdding(true);
    try {
      await api.post('/api/assistant/memories', { text: said });
      setText('');
      await qc.invalidateQueries({ queryKey: KEY });
    } catch (err) {
      toastError(err);
    } finally {
      setAdding(false);
    }
  };

  return (
    <section className="mb-6" aria-label="Memories">
      <div className="flex items-center gap-2 mb-2">
        <Brain size={14} className="text-accent" />
        <span className="text-[13px] font-semibold text-ink-strong">Memories</span>
        <span className="text-[12px] text-faint">what Friday remembers about you and your machine</span>
        <span className="flex-1" />
        {retiredCount > 0 && (
          <button
            onClick={() => setShowRetired(v => !v)}
            className="text-[12px] text-muted hover:text-ink transition-colors"
          >
            {showRetired ? 'Hide retired' : 'Show retired'}
          </button>
        )}
      </div>

      {shown.length === 0 ? (
        <div className="text-[12.5px] text-faint px-1 mb-2">Friday has not remembered anything yet.</div>
      ) : (
        <div className="bg-panel border border-bord rounded-xl overflow-hidden mb-2">
          {shown.map(m => (
            <div
              key={m.id}
              className={`flex items-center gap-3 px-3 py-2 border-b border-bord last:border-b-0 ${m.status === 'retired' ? 'opacity-50' : ''}`}
            >
              <span
                className="text-[11px] font-medium rounded px-1.5 py-0.5 shrink-0"
                style={{
                  color: KIND_COLOR[m.kind],
                  background: `color-mix(in srgb, ${KIND_COLOR[m.kind]} 14%, transparent)`,
                }}
              >
                {m.kind}
              </span>
              <span className="flex-1 min-w-0 text-[13px] text-ink break-words">{m.text}</span>
              <span
                className="w-12 h-1 rounded bg-bord shrink-0 overflow-hidden"
                title={`importance ${Math.round(m.importance * 100)}%`}
                aria-hidden
              >
                <span className="block h-full bg-accent/60" style={{ width: `${Math.round(m.importance * 100)}%` }} />
              </span>
              {m.status === 'active' ? (
                <Button size="sm" variant="ghost" onClick={() => void forget(m)} aria-label={`Forget: ${m.text}`}>
                  Forget
                </Button>
              ) : (
                <span className="text-[12px] text-faint w-[52px] text-center">retired</span>
              )}
            </div>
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
          value={text}
          onChange={e => setText(e.target.value)}
          placeholder="Remember something"
          aria-label="Remember something"
          maxLength={1000}
        />
        <Button type="submit" variant="primary" disabled={!text.trim() || adding}>
          Add
        </Button>
      </form>
    </section>
  );
}
