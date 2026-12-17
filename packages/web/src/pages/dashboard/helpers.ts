// The small shared vocabulary of the dashboard's sections: the status order the
// cards and their bar both follow, the one way a row links back to a task, and the
// two clocks (a ticking elapsed time, a static "waited 2h").
//
// A plain module with no JSX, so it exports helpers and hooks freely without
// tripping React Fast Refresh - the same reason pages/task/status.ts exists.

import { useEffect, useState } from 'react';
import type { DashboardPayload } from '../../api';

// The six task statuses in board order, with the text colour the counts have always
// used and the fill the segmented bar above them draws. Backlog and Done are the
// quiet ends of the bar; running, waiting and review are the ones worth a glance.
export const COUNT_META: { id: string; label: string; cls: string; bar: string }[] = [
  { id: 'backlog', label: 'Backlog', cls: 'text-muted', bar: 'bg-faint/40' },
  { id: 'ready', label: 'Ready', cls: 'text-muted', bar: 'bg-muted/50' },
  { id: 'running', label: 'Running', cls: 'text-accent', bar: 'bg-accent' },
  { id: 'waiting', label: 'Waiting', cls: 'text-warn', bar: 'bg-warn' },
  { id: 'review', label: 'Review', cls: 'text-ok', bar: 'bg-ok' },
  { id: 'done', label: 'Done', cls: 'text-muted', bar: 'bg-faint/25' },
];

// Every dashboard row that points at a task points at it the same way: the
// project's board with the task page open. The header's Answer button and the
// thread itself land the person on the right card, so a row never has to say
// which one.
export function taskPath(projectId: number, taskId: number): string {
  return `/projects/${projectId}/board?task=${taskId}`;
}

/**
 * `Date.now()` re-read once a second while `active`, so an elapsed time counts up
 * on its own between dashboard refetches. Idle - and holding no interval at all -
 * when nothing is running.
 */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

/** How long a run has been going, as `m:ss` under an hour and `h:mm:ss` over it. */
export function formatElapsed(from: string, now: number): string {
  const started = new Date(from).getTime();
  if (!Number.isFinite(started)) return '';
  const total = Math.max(0, Math.round((now - started) / 1000));
  const pad = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** How long ago something happened, as the shortest thing that is still true: `5m`, `2h`, `3d`. */
export function shortSince(iso: string | null | undefined): string {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'moments';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The header's one sentence: "3 running, 1 waiting on you, 2 ready to merge, 1 failed."
 * Only the non-zero parts are said, and when nothing is happening at all the line
 * says so rather than listing four zeroes.
 */
export function summarySentence(data: DashboardPayload): string {
  const parts = [
    [data.stats.running, 'running'],
    // Deliberately the unanswered questions plus the AI drafts ready or failed, not
    // stats.waiting (runs paused on a question): what is waiting on the *person*
    // is the thing they can act on.
    [data.waiting.length + (data.drafts?.length ?? 0), 'waiting on you'],
    [data.stats.review, 'ready to merge'],
    [data.stats.failed, 'failed'],
  ] as const;
  const said = parts.filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`);
  if (!said.length) return 'Nothing is waiting on you. The agents have it covered.';
  return `${said.join(', ')}.`;
}
