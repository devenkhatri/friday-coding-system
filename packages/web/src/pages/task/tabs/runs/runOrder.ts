import type { ProjectDetail, Run } from '../../../../api';

// How the runs on a task are ordered and named. Plain functions, kept out of
// RunSelector.tsx so that file exports only its component.

// Newest first, by when the run started; runs that began in the same second
// (a task launched across two repositories at once) fall back to their id, so
// the order never depends on the array the server happened to send.
export function newestFirst(runs: Run[]): Run[] {
  return [...runs].sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)) || b.id - a.id);
}

// Whether this task's runs span more than one repository, or mix a whole-project
// run in with repository ones - the only case where naming a run's scope tells
// the reader something the rows do not already say for themselves.
export function spansScopes(runs: Run[]): boolean {
  const keys = new Set(runs.map(r => (r.scope === 'project' ? 'project' : `repo:${r.repo_id}`)));
  return keys.size > 1;
}

export function scopeLabel(run: Run, project: ProjectDetail): string {
  if (run.scope === 'project') return 'Whole project';
  return project.repos.find(r => r.id === run.repo_id)?.name ?? `repo #${run.repo_id}`;
}

// How much static context a run's prompts carried: plain below 1000 characters,
// one decimal in thousands - "640" next to "18.4K", never "18400".
export function formatContextChars(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);
}

// The run a tab shows: the one a person picked, else the run in flight, else the
// newest one.
export function pickRun(runs: Run[], pickedId: number | null, activeRunId: number | null): Run | null {
  const picked = pickedId != null ? runs.find(r => r.id === pickedId) : undefined;
  if (picked) return picked;
  const fallbackId = activeRunId ?? newestFirst(runs)[0]?.id ?? null;
  return runs.find(r => r.id === fallbackId) ?? null;
}
