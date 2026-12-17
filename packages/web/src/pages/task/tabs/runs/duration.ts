import type { Run } from '../../../../api';

// How long something took, in the words a person uses about their own morning:
// "45s", "12m 30s", "2h 5m". Never a bare number of milliseconds and never a
// clock time - the Runs tab reads as a record of effort, not of timestamps.
//
// Lives beside the tab rather than in ui.tsx because it is the only place that
// wants a span; timeAgo answers the different question of how long ago.

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

// A span that has not ended yet is measured against now, so a stage that is
// working counts up while somebody watches it (the tab ticks a clock for
// exactly this, see useNow in ../../hooks.ts). Null when nothing ever started,
// which is every stage still pending and every stage written before runs
// recorded their own times at all.
export function durationText(started?: string | null, finished?: string | null): string | null {
  if (!started) return null;
  const from = Date.parse(started);
  if (Number.isNaN(from)) return null;
  const to = finished ? Date.parse(finished) : Date.now();
  if (Number.isNaN(to)) return null;
  return formatDuration(to - from);
}

// Whether a span is still running, and so whether the tab needs a ticking clock.
export function isOpenSpan(started?: string | null, finished?: string | null): boolean {
  return !!started && !finished;
}

// Whether anything on a run is still being measured against the clock - the run
// itself, or a stage that started and has not reached done or failed - so a tab
// showing it ticks while that is true and sits still the rest of the time.
export function runIsLive(run: Run): boolean {
  return (
    isOpenSpan(run.started_at, run.finished_at) ||
    run.stages.some(s => isOpenSpan(s.started_at, s.finished_at) && s.status !== 'done' && s.status !== 'failed')
  );
}
