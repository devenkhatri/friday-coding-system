import { useState } from 'react';
import { Check, Pencil, RotateCcw, Trash2, X } from 'lucide-react';
import { Badge, Button, Select, Textarea, timeAgo } from '../../ui';
import { LESSON_CATEGORIES, type Lesson, type LessonCategory } from '../../api';

const TIER_COLOR: Record<string, string> = {
  project: 'var(--accent)',
  system: 'var(--yellow)',
  global: 'var(--green)',
  assistant: '#a78bfa',
};
const TIER_NAME: Record<string, string> = {
  project: 'project',
  system: 'system',
  global: 'global',
  assistant: 'about you',
};

// A fixed hue per category, distinct from the tier colors above and legible in
// both themes (docs/memory-categories-plan.md, Phase 4). 'general' stays
// neutral: it is never a topic a lesson is filed under on purpose.
const CATEGORY_COLOR: Record<LessonCategory, string> = {
  testing: '#0673b8',
  verification: '#0ea5e9',
  git: '#0d9163',
  tooling: '#d97706',
  architecture: '#7c5cf0',
  data: '#8b5cf6',
  ui: '#d6365c',
  process: '#b45309',
  domain: '#059669',
  general: 'var(--muted)',
};

export function LessonCard({
  lesson: l,
  editing,
  onStartEdit,
  onEditChange,
  onCancelEdit,
  onSaveEdit,
  onPatch,
  onRemove,
  onCategoryChange,
}: {
  lesson: Lesson;
  // Set only while this lesson is the one being edited; null otherwise.
  editing: { situation: string; rule: string } | null;
  onStartEdit: () => void;
  onEditChange: (patch: Partial<{ situation: string; rule: string }>) => void;
  onCancelEdit: () => void;
  onSaveEdit: () => void;
  onPatch: (body: Record<string, unknown>, done: string) => void;
  onRemove: () => void;
  onCategoryChange: (category: string) => void;
}) {
  // The category badge becomes this select the moment it is clicked, opened
  // right away; choosing an option applies it, and dismissing without
  // choosing (Escape, an outside click) reverts to the badge untouched.
  const [editingCategory, setEditingCategory] = useState(false);

  return (
    <div className={`bg-panel border border-bord rounded-xl px-4 py-3 ${l.status === 'retired' ? 'opacity-60' : ''}`}>
      {editing ? (
        <div className="flex flex-col gap-2">
          <label className="text-[11px] uppercase tracking-wide text-muted">When</label>
          <Textarea rows={2} value={editing.situation} onChange={e => onEditChange({ situation: e.target.value })} />
          <label className="text-[11px] uppercase tracking-wide text-muted">Rule</label>
          <Textarea rows={3} value={editing.rule} onChange={e => onEditChange({ rule: e.target.value })} />
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={onCancelEdit}>
              <X size={12} /> Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={onSaveEdit}
              disabled={!editing.situation.trim() || !editing.rule.trim()}
            >
              <Check size={12} /> Save
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-start gap-2">
            <div className="flex-1 min-w-0">
              <div className="text-[13px] text-ink">
                <span className="text-muted">When</span> {l.situation}
              </div>
              {l.symptom && (
                <div className="text-[12px] text-muted mt-0.5">
                  <span className="text-faint">Symptom:</span> {l.symptom}
                </div>
              )}
              <div className="text-[13px] text-ink-strong mt-1">
                <span className="text-muted font-normal">Rule:</span> {l.rule}
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button title="Edit" onClick={onStartEdit} className="text-faint hover:text-ink transition-colors p-1">
                <Pencil size={13} />
              </button>
              {l.status === 'active' ? (
                <button
                  title="Retire (keep on record, stop injecting)"
                  onClick={() => onPatch({ status: 'retired' }, 'Lesson retired')}
                  className="text-faint hover:text-ink transition-colors p-1"
                >
                  <X size={13} />
                </button>
              ) : (
                <button
                  title="Restore"
                  onClick={() => onPatch({ status: 'active' }, 'Lesson restored')}
                  className="text-faint hover:text-ink transition-colors p-1"
                >
                  <RotateCcw size={13} />
                </button>
              )}
              <button title="Delete" onClick={onRemove} className="text-faint hover:text-danger transition-colors p-1">
                <Trash2 size={13} />
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-2 text-[11.5px] text-faint">
            <Badge color={TIER_COLOR[l.tier]} soft>
              {TIER_NAME[l.tier] ?? l.tier}
            </Badge>
            {editingCategory ? (
              <Select
                value={l.category}
                onChange={e => {
                  onCategoryChange(e.target.value);
                  setEditingCategory(false);
                }}
                onOpenChange={open => {
                  if (!open) setEditingCategory(false);
                }}
                aria-label={`Category for lesson ${l.id}`}
                className="h-6 text-[11px]"
              >
                {LESSON_CATEGORIES.map(c => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </Select>
            ) : (
              <button type="button" onClick={() => setEditingCategory(true)} title="Change category">
                <Badge color={CATEGORY_COLOR[l.category]} soft>
                  {l.category}
                </Badge>
              </button>
            )}
            <Confidence value={l.confidence} />
            <span>seen {l.times_seen}x</span>
            {l.times_helped > 0 && <span className="text-ok">helped {l.times_helped}x</span>}
            {l.times_applied > 0 && <span className="text-ok">applied {l.times_applied}x</span>}
            {l.times_failed > 0 && <span className="text-danger">failed {l.times_failed}x</span>}
            {(l.scope.stage_ids?.length ?? 0) > 0 && <span>stages: {l.scope.stage_ids!.join(', ')}</span>}
            {(l.scope.keywords?.length ?? 0) > 0 && (
              <span className="truncate max-w-[280px]">keywords: {l.scope.keywords!.join(', ')}</span>
            )}
            <span>{l.provenance === 'human' ? 'written by a human' : `from ${l.provenance}`}</span>
            {l.last_used_at && <span>used {timeAgo(l.last_used_at)}</span>}
          </div>
        </>
      )}
    </div>
  );
}

function Confidence({ value }: { value: number }) {
  const pct = Math.round(value * 100);
  return (
    <span className="inline-flex items-center gap-1.5" title={`confidence ${pct}%`}>
      <span className="inline-block w-12 h-1.5 rounded-full bg-bord2 overflow-hidden">
        <span className="block h-full bg-accent" style={{ width: `${pct}%` }} />
      </span>
      <span>{pct}%</span>
    </span>
  );
}
