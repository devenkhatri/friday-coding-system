import { useEffect, useState } from 'react';
import { shownJob, shownJobExpiresIn, type JobState } from './jobs';

// The job whose card the panel shows: the active one, or the latest finished one
// for a minute after it ends. Re-renders once when the finished card expires.
export function useShownJob(jobs: Record<number, JobState>): JobState | null {
  const [, tick] = useState(0);
  const now = Date.now();
  const shown = shownJob(jobs, now);
  const wait = shownJobExpiresIn(shown, now);
  const id = shown?.job.id;
  useEffect(() => {
    if (wait === null) return;
    const t = window.setTimeout(() => tick(n => n + 1), wait + 50);
    return () => window.clearTimeout(t);
  }, [wait, id]);
  return shown;
}
