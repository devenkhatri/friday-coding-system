import { CategoryPicker } from '../../components/CategoryPicker';
import { Select } from '../../ui';
import type { Filters } from './filters';

// The Lessons tab's filter bar: category chips plus a select each for
// workflow, stage, tier, and provenance. Filters combine with AND and live in
// the caller's state, not the URL (docs/memory-categories-plan.md, Phase 4).

const TIERS = ['project', 'system', 'global', 'assistant'];
const TIER_LABEL: Record<string, string> = {
  project: 'project',
  system: 'system',
  global: 'global',
  assistant: 'about you',
};
const PROVENANCES = ['post-mortem', 'reflection', 'human'];
const PROVENANCE_LABEL: Record<string, string> = {
  'post-mortem': 'post-mortem',
  reflection: 'reflection',
  human: 'written by a human',
};

export function FilterBar({
  filters,
  onChange,
  counts,
  workflows,
  stages,
}: {
  filters: Filters;
  onChange: (next: Filters) => void;
  counts: Record<string, number>;
  workflows: string[];
  stages: string[];
}) {
  const set = (patch: Partial<Filters>) => onChange({ ...filters, ...patch });
  return (
    <div className="flex flex-wrap items-center gap-2 mb-3">
      <CategoryPicker
        value={filters.categories}
        onChange={categories => set({ categories })}
        counts={counts}
        aria-label="Filter by category"
      />
      <Select
        value={filters.workflow}
        onChange={e => set({ workflow: e.target.value })}
        aria-label="Filter by workflow"
        className="h-7.5 text-[12.5px]"
      >
        <option value="">Any workflow</option>
        {workflows.map(w => (
          <option key={w} value={w}>
            {w}
          </option>
        ))}
      </Select>
      <Select
        value={filters.stage}
        onChange={e => set({ stage: e.target.value })}
        aria-label="Filter by stage"
        className="h-7.5 text-[12.5px]"
      >
        <option value="">Any stage</option>
        {stages.map(s => (
          <option key={s} value={s}>
            {s}
          </option>
        ))}
      </Select>
      <Select
        value={filters.tier}
        onChange={e => set({ tier: e.target.value })}
        aria-label="Filter by tier"
        className="h-7.5 text-[12.5px]"
      >
        <option value="">Any tier</option>
        {TIERS.map(t => (
          <option key={t} value={t}>
            {TIER_LABEL[t]}
          </option>
        ))}
      </Select>
      <Select
        value={filters.provenance}
        onChange={e => set({ provenance: e.target.value })}
        aria-label="Filter by source"
        className="h-7.5 text-[12.5px]"
      >
        <option value="">Any source</option>
        {PROVENANCES.map(p => (
          <option key={p} value={p}>
            {PROVENANCE_LABEL[p]}
          </option>
        ))}
      </Select>
    </div>
  );
}
