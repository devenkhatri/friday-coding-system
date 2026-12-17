import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type AssistantJob, type AssistantJobDetail, type RunEvent } from '../api';
import { toastError } from '../ui';
import { useLiveEvent } from '../live';
import { applyJobEvent, fromDetail, isActive, type JobState } from './jobs';

// The operator's jobs as this tab knows them: seeded from a detail fetch, kept
// current by the job_event messages on the live stream (live.ts), and
// acted on through the confirm, deny, hint and stop routes. At most one job is
// running or waiting at a time; that one is `activeJob`.
//
// An event for a job that is still being fetched is queued and applied right
// after the seed, so nothing that happened during the round trip is lost.

export interface JobsApi {
  jobs: Record<number, JobState>;
  activeJob: JobState | null;
  confirmJob: (jobId: number, confirmationId: number) => Promise<void>;
  denyJob: (jobId: number, confirmationId: number) => Promise<void>;
  stopJob: (jobId: number) => Promise<void>;
  sayToJob: (jobId: number, text: string) => Promise<void>;
  // Keep or drop the procedure proposed after a job; the proposal leaves the card once the server has it.
  acceptSkill: (jobId: number, versionId: number) => Promise<void>;
  rejectSkill: (jobId: number, versionId: number) => Promise<void>;
  // Fetch a job's detail and keep it. `report` toasts a failed fetch; the
  // quiet default is for a reload, where a tab with no operator is normal.
  seedJob: (jobId: number, opts?: { report?: boolean }) => void;
}

export function useJobs(): JobsApi {
  const [jobs, setJobs] = useState<Record<number, JobState>>({});
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  const mounted = useRef(true);
  // Job id -> events that arrived while its detail was being fetched.
  const inflight = useRef(new Map<number, RunEvent[]>());

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const activeJob = useMemo(() => Object.values(jobs).find(isActive) ?? null, [jobs]);

  const seedJob = useCallback((jobId: number, opts: { report?: boolean; first?: RunEvent } = {}) => {
    if (inflight.current.has(jobId)) {
      if (opts.first) inflight.current.get(jobId)!.push(opts.first);
      return;
    }
    inflight.current.set(jobId, opts.first ? [opts.first] : []);
    api
      .get<AssistantJobDetail>(`/api/computer/jobs/${jobId}`)
      .then(d => {
        const queued = inflight.current.get(jobId) ?? [];
        inflight.current.delete(jobId);
        if (!mounted.current) return;
        setJobs(prev => {
          let next = fromDetail(d);
          // A job already on screen keeps its "resuming" note until the server says otherwise.
          if (prev[jobId]?.resuming && next.job.status === 'waiting') next = { ...next, resuming: true };
          for (const ev of queued) next = applyJobEvent(next, ev);
          return { ...prev, [jobId]: next };
        });
      })
      .catch(err => {
        inflight.current.delete(jobId);
        if (opts.report && mounted.current) toastError(err);
      });
  }, []);

  // A reload picks the running job's card back up.
  useEffect(() => {
    api
      .get<{ jobs: AssistantJob[] }>('/api/computer/jobs?limit=1')
      .then(r => {
        const j = r.jobs[0];
        if (j && (j.status === 'running' || j.status === 'waiting')) seedJob(j.id);
      })
      .catch(() => {});
  }, [seedJob]);

  useLiveEvent('job_event', m => {
    if (typeof m.job_id !== 'number' || !m.event) return;
    const { job_id: id, event } = m;
    if (jobsRef.current[id]) setJobs(prev => (prev[id] ? { ...prev, [id]: applyJobEvent(prev[id], event) } : prev));
    else seedJob(id, { first: event });
  });

  const post = useCallback(async (jobId: number, action: string, body?: unknown, holds = false) => {
    try {
      await api.post(`/api/computer/jobs/${jobId}/${action}`, body);
      // The answer is in; until the next status event the card says so rather than asking again.
      if (holds && mounted.current)
        setJobs(prev =>
          prev[jobId] ? { ...prev, [jobId]: { ...prev[jobId], confirmation: null, resuming: true } } : prev,
        );
    } catch (err) {
      toastError(err);
    }
  }, []);

  const decideSkill = useCallback(async (jobId: number, versionId: number, verb: 'accept' | 'reject') => {
    const proposal = jobsRef.current[jobId]?.proposal;
    if (!proposal || proposal.versionId !== versionId) return;
    try {
      await api.post(`/api/assistant/skills/${proposal.skillId}/versions/${versionId}/${verb}`);
      if (mounted.current)
        setJobs(prev =>
          prev[jobId]?.proposal?.versionId === versionId
            ? { ...prev, [jobId]: { ...prev[jobId], proposal: null } }
            : prev,
        );
    } catch (err) {
      toastError(err);
    }
  }, []);

  return {
    jobs,
    activeJob,
    seedJob,
    confirmJob: useCallback(
      (jobId, confirmationId) => post(jobId, 'confirm', { confirmation_id: confirmationId }, true),
      [post],
    ),
    denyJob: useCallback(
      (jobId, confirmationId) => post(jobId, 'deny', { confirmation_id: confirmationId }, true),
      [post],
    ),
    stopJob: useCallback(jobId => post(jobId, 'stop'), [post]),
    sayToJob: useCallback((jobId, text) => post(jobId, 'say', { text }, true), [post]),
    acceptSkill: useCallback((jobId, versionId) => decideSkill(jobId, versionId, 'accept'), [decideSkill]),
    rejectSkill: useCallback((jobId, versionId) => decideSkill(jobId, versionId, 'reject'), [decideSkill]),
  };
}
