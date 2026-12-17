import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, GraduationCap, ShieldCheck } from 'lucide-react';
import { api, type LearningData, type Lesson } from '../../api';
import { Button, EmptyState, Spinner, toastError, useToast } from '../../ui';
import { FilterBar } from './FilterBar';
import { Goals } from './Goals';
import { Memories } from './Memories';
import { Skills } from './Skills';
import { EMPTY_FILTERS, type Filters } from './filters';
import { IncidentRow } from './IncidentRow';
import { LessonCard } from './LessonCard';

// The Lessons view of the Memory page: what the failure learning loop has
// learned, how much each lesson has earned its place, and the incidents behind
// it. Split out of the single Lessons.tsx (which stays as a re-exporting
// barrel) once the filter bar and per-lesson category editing pushed it past
// the file-size guideline - see FilterBar.tsx, LessonCard.tsx, IncidentRow.tsx.

export default function Lessons({ projectId }: { projectId: string }) {
  const toast = useToast();
  const [showRetired, setShowRetired] = useState(false);
  const [editing, setEditing] = useState<{ id: number; situation: string; rule: string } | null>(null);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const { data, isLoading, refetch } = useQuery<LearningData>({
    queryKey: ['lessons', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/lessons`),
  });

  if (isLoading || !data)
    return (
      <div className="flex items-center justify-center py-16">
        <Spinner />
      </div>
    );

  const url = (id: number) => `/api/projects/${projectId}/lessons/${id}`;
  // Lessons about how you talk to the assistant sit first: they are yours alone.
  const all = [...(data.about_you ?? []), ...data.lessons];
  const visible = all.filter(l => showRetired || l.status === 'active');
  const retiredCount = all.length - all.filter(l => l.status === 'active').length;

  const workflows = [...new Set(visible.map(l => l.scope.workflow).filter((w): w is string => !!w))].sort();
  const stages = [...new Set(visible.flatMap(l => l.scope.stage_ids ?? []))].sort();
  const matchesFilters = (l: Lesson) =>
    (filters.categories.length === 0 || filters.categories.includes(l.category)) &&
    (!filters.workflow || l.scope.workflow === filters.workflow) &&
    (!filters.stage || (l.scope.stage_ids ?? []).includes(filters.stage)) &&
    (!filters.tier || l.tier === filters.tier) &&
    (!filters.provenance || l.provenance === filters.provenance);
  const lessons = visible.filter(matchesFilters);

  const patch = async (id: number, body: Record<string, unknown>, done: string) => {
    try {
      await api.patch(url(id), body);
      await refetch();
      toast(done);
    } catch (err) {
      toastError(err);
    }
  };
  const remove = async (l: Lesson) => {
    if (!confirm('Delete this lesson? Friday forgets it for good; retiring keeps it out of prompts but on record.'))
      return;
    try {
      await api.del(url(l.id));
      await refetch();
      toast('Lesson deleted');
    } catch (err) {
      toastError(err);
    }
  };
  const saveEdit = async () => {
    if (!editing) return;
    await patch(editing.id, { situation: editing.situation, rule: editing.rule }, 'Lesson saved; it is yours now');
    setEditing(null);
  };

  const s = data.stats;
  return (
    <div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-4">
        <Stat label="Active lessons" value={s.active} />
        <Stat label="Times a lesson helped" value={s.helped} />
        <Stat label="Failures recorded" value={s.incidents} />
        <Stat label="Still unresolved" value={s.open_incidents} tone={s.open_incidents ? 'warn' : undefined} />
      </div>

      <Memories />
      <Goals />
      <Skills />

      <div className="flex items-center gap-2 mb-2">
        <GraduationCap size={14} className="text-accent" />
        <span className="text-[13px] font-semibold text-ink-strong">Lessons</span>
        <span className="text-[12px] text-faint">ranked into a stage's prompt when its situation matches</span>
        <span className="flex-1" />
        {retiredCount > 0 && (
          <button
            onClick={() => setShowRetired(v => !v)}
            className="text-[12px] text-muted hover:text-ink transition-colors"
          >
            {showRetired ? 'Hide' : 'Show'} {retiredCount} retired
          </button>
        )}
      </div>

      {visible.length > 0 && (
        <FilterBar
          filters={filters}
          onChange={setFilters}
          counts={s.by_category}
          workflows={workflows}
          stages={stages}
        />
      )}

      {visible.length === 0 ? (
        <EmptyState icon={<ShieldCheck size={24} />} title="Nothing learned from failures yet">
          When a stage fails, a run dies, or you send work back, Friday records the incident, pairs it with what fixed
          it, and writes the lesson here.
        </EmptyState>
      ) : lessons.length === 0 ? (
        <EmptyState icon={<ShieldCheck size={24} />} title="No lessons match these filters">
          <Button size="sm" className="mt-2" onClick={() => setFilters(EMPTY_FILTERS)}>
            Clear filters
          </Button>
        </EmptyState>
      ) : (
        <div className="flex flex-col gap-2">
          {lessons.map(l => (
            <LessonCard
              key={l.id}
              lesson={l}
              editing={editing?.id === l.id ? editing : null}
              onStartEdit={() => setEditing({ id: l.id, situation: l.situation, rule: l.rule })}
              onEditChange={patchEdit => setEditing(e => (e ? { ...e, ...patchEdit } : e))}
              onCancelEdit={() => setEditing(null)}
              onSaveEdit={() => void saveEdit()}
              onPatch={(body, done) => void patch(l.id, body, done)}
              onRemove={() => void remove(l)}
              onCategoryChange={category => void patch(l.id, { category }, 'Category updated')}
            />
          ))}
        </div>
      )}

      <div className="flex items-center gap-2 mt-6 mb-2">
        <AlertTriangle size={14} className="text-warn" />
        <span className="text-[13px] font-semibold text-ink-strong">Recent failures</span>
        <span className="text-[12px] text-faint">every signal the loop recorded, and what fixed it</span>
      </div>
      {data.incidents.length === 0 ? (
        <div className="text-[12.5px] text-faint px-1">No failures recorded in this project.</div>
      ) : (
        <div className="bg-panel border border-bord rounded-xl overflow-hidden">
          {data.incidents.map(i => (
            <IncidentRow key={i.id} i={i} projectId={projectId} prefix={data.project_prefix} />
          ))}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: 'warn' }) {
  return (
    <div className="bg-panel border border-bord rounded-xl px-3 py-2">
      <div className={`text-[18px] font-semibold ${tone === 'warn' ? 'text-warn' : 'text-ink-strong'}`}>{value}</div>
      <div className="text-[11.5px] text-faint">{label}</div>
    </div>
  );
}
