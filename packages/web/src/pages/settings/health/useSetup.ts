import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api, type SetupJob, type SetupOverview, type SetupStepId } from '../../../api';
import { toastError } from '../../../ui';

// The machine setup API behind the Health tab: what this machine can do on its
// own, and the one step that may be running right now.
//
// A job lives for seconds to a minute and only one admin ever watches it, so the
// page polls it rather than adding an event type whose unscoped `state` would
// refetch every query on every output line - see docs/health-setup-plan.md,
// "The setup service".

const POLL_MS = 1000;

/** The platform, which steps can run here, the active job, and the Git identity. */
export function useSetupOverview() {
  return useQuery<SetupOverview>({ queryKey: ['setup'], queryFn: () => api.get('/api/setup') });
}

export interface SetupJobHandle {
  job: SetupJob | null;
  start: (step: SetupStepId) => void;
  sendInput: (text: string) => void;
  cancel: () => void;
  reset: () => void;
}

// Everything the doctor's answer depends on, so a finished step never leaves the
// page describing the machine as it was before. The server refreshes its own
// doctor cache and the gh roster when a job ends, so this only has to refetch -
// the page never has to press Re-check.
function invalidateMachine(qc: QueryClient): void {
  for (const key of [['doctor'], ['setup'], ['gh-accounts']]) void qc.invalidateQueries({ queryKey: key });
}

/**
 * The one setup step this page is watching: the job it started, or the one that
 * was already running when the page loaded.
 */
export function useSetupJob(): SetupJobHandle {
  const qc = useQueryClient();
  const { data: overview } = useSetupOverview();
  const [jobId, setJobId] = useState<string | null>(null);
  // Adopting the server's active job is a one-shot. After the first overview
  // lands, the id this hook holds is its own, and a later overview - refetched
  // the moment that job ends, so `active` is null by then - must not clear it.
  const adopted = useRef(false);
  // The job id whose ending has already been acted on, so the invalidation
  // happens once however many times the finished job is rendered.
  const settled = useRef('');

  useEffect(() => {
    if (adopted.current || !overview) return;
    adopted.current = true;
    if (overview.active) setJobId(overview.active.id);
  }, [overview]);

  const { data: job } = useQuery<SetupJob>({
    queryKey: ['setup-job', jobId],
    queryFn: () => api.get(`/api/setup/jobs/${jobId ?? ''}`),
    enabled: !!jobId,
    refetchInterval: q => (q.state.data?.status === 'running' ? POLL_MS : false),
  });

  useEffect(() => {
    if (!job || job.status === 'running' || settled.current === job.id) return;
    settled.current = job.id;
    invalidateMachine(qc);
  }, [job, qc]);

  const start = useCallback(
    (step: SetupStepId) => {
      adopted.current = true;
      void (async () => {
        try {
          const started = await api.post<SetupJob>(`/api/setup/steps/${step}`);
          qc.setQueryData(['setup-job', started.id], started);
          setJobId(started.id);
        } catch (err) {
          toastError(err);
        }
      })();
    },
    [qc],
  );

  const sendInput = useCallback(
    (text: string) => {
      if (!jobId) return;
      void (async () => {
        try {
          await api.post(`/api/setup/jobs/${jobId}/input`, { text });
          await qc.invalidateQueries({ queryKey: ['setup-job', jobId] });
        } catch (err) {
          toastError(err);
        }
      })();
    },
    [jobId, qc],
  );

  // The kill only asks the process tree to stop; the job reaches 'failed' on the
  // exit that follows, which the poll picks up like any other ending.
  const cancel = useCallback(() => {
    if (!jobId) return;
    void (async () => {
      try {
        const canceled = await api.post<SetupJob>(`/api/setup/jobs/${jobId}/cancel`);
        qc.setQueryData(['setup-job', jobId], canceled);
      } catch (err) {
        toastError(err);
      }
    })();
  }, [jobId, qc]);

  const reset = useCallback(() => setJobId(null), []);

  return { job: job ?? null, start, sendInput, cancel, reset };
}
