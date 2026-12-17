// The Lessons tab's filter state - a plain module (not .tsx) so FilterBar.tsx
// and Lessons.tsx can share it without a file that mixes a component export
// with non-component exports (react-refresh/only-export-components).
export interface Filters {
  categories: string[];
  workflow: string;
  stage: string;
  tier: string;
  provenance: string;
}
export const EMPTY_FILTERS: Filters = { categories: [], workflow: '', stage: '', tier: '', provenance: '' };
