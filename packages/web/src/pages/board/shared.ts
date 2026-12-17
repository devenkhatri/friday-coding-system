import { type RunEvent, type Task } from '../../api';

// Small helpers shared across the board's zones, rows and dialogs.

export const minutesSince = (iso: string): number => Math.max(0, (Date.now() - new Date(iso).getTime()) / 60000);

export function elapsedLabel(iso: string): string {
  const m = Math.floor(minutesSince(iso));
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function formatEvent(e: RunEvent): string {
  if (e.type === 'tool') return `> ${e.name} ${String(e.detail ?? '').slice(0, 60)}`.trim();
  if (e.type === 'text')
    return String(e.text ?? '')
      .replace(/\s+/g, ' ')
      .slice(0, 80);
  if (e.type === 'question') return `Q: ${String(e.question ?? '').slice(0, 70)}`;
  if (e.type === 'stage_start') return `stage: ${e.title ?? e.stage}`;
  if (e.type === 'note') return String(e.text ?? '').slice(0, 80);
  return '';
}

// The first line of what the human typed, as a stand-in heading for a ticket that has
// no title yet. Clipped plainly: this is a label, not ticket text.
export function firstLine(text: string | undefined): string {
  const line = (text ?? '').split('\n').find(l => l.trim()) ?? '';
  return line.trim().length > 60 ? line.trim().slice(0, 57) + '...' : line.trim();
}

// The agent's raw stream turned into something a person waiting on a ticket can read.
// Tool calls become what the tool is for; its own text beats any label Friday could
// invent, so when text arrives it wins. Shared by the board's Drafting row and the
// new-task dialog, which narrate the same draft from two places.
export function draftLine(e: RunEvent): string {
  const detail = String(e.detail ?? '').trim();
  const tail = (s: string) => (s.length > 52 ? '...' + s.slice(-49) : s);
  switch (e.type) {
    case 'init':
      return 'Reading the project';
    case 'tool':
      if (e.name === 'Read') return `Reading ${tail(detail)}`;
      if (e.name === 'Glob') return `Looking for ${tail(detail)}`;
      if (e.name === 'Grep') return `Searching for ${tail(detail)}`;
      return `${e.name} ${tail(detail)}`.trim();
    case 'text':
      return String(e.text ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
    case 'tool_error':
      return 'That lookup failed; trying another way';
    case 'result':
      return 'Writing the ticket';
    default:
      return '';
  }
}

export const isToday = (iso: string | null | undefined): boolean =>
  !!iso && new Date(iso).toDateString() === new Date().toDateString();

// Nothing records "completed at" separately: a task's last touch is the moment it
// was approved, which is what the Done list sorts and filters on.
export const finishedAt = (t: Task): string => t.updated_at ?? t.created_at;

// A task attached to more than one repository does not run once - it runs once per
// repo, each in its own worktree, on its own branch, ending in its own pull request
// (routes/tasks.ts POST /tasks/:id/start -> runner.startTaskForRepos). Nothing on
// the way to the Run button said so, so the runs that came back read as one task
// started twice, and the two agents were left racing over the same ticket. Say the
// number out loud while it can still be called off - in product terms, since this is
// the one sentence a person has to read to decide whether to go ahead. Repository
// names are still worth showing, so they follow as detail rather than lead the point.
//
// The count comes from repo_ids rather than the names, because a repo row deleted
// mid-flight still gets a run; it just cannot be named.
export function confirmMultiRepoStart(task: Pick<Task, 'repo_ids'>, repos: { id: number; name: string }[]): boolean {
  const n = task.repo_ids.length;
  if (n < 2) return true;
  const names = task.repo_ids.map(id => repos.find(r => r.id === id)?.name ?? `repo #${id}`);
  return window.confirm(
    `This task will run in ${n} repositories at once; each gets its own run, branch, and pull request ` +
      `(${names.join(', ')}).\n\n` +
      `They start together and don't share work, so every agent works from the same ticket.\n\n` +
      `Start all ${n}?`,
  );
}

export type DoneSort = 'recent' | 'oldest' | 'title' | 'priority';

export const DONE_SORTS: { id: DoneSort; label: string }[] = [
  { id: 'recent', label: 'Finished: newest first' },
  { id: 'oldest', label: 'Finished: oldest first' },
  { id: 'title', label: 'Title A-Z' },
  { id: 'priority', label: 'Priority' },
];

// Ranges rather than two date pickers: "what did we finish this week" is the
// question this list gets asked, and it takes one click to answer.
export const DONE_RANGES: { id: string; label: string; days: number | null }[] = [
  { id: 'all', label: 'Any time', days: null },
  { id: 'today', label: 'Today', days: null },
  { id: '7d', label: 'Last 7 days', days: 7 },
  { id: '30d', label: 'Last 30 days', days: 30 },
];
