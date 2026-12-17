import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { emitLive } from '../live';
import type { RunEvent } from '../api';
import { useJobs } from './useJobs';

afterEach(() => vi.unstubAllGlobals());

const job = (status: string) => ({
  id: 5,
  user_id: 7,
  session_id: null,
  project_id: null,
  goal: 'tidy the desktop',
  status,
  model: '',
  attempt: 1,
  summary: '',
  cost_usd: 0,
  created_at: '2026-10-01T10:00:00.000Z',
  updated_at: '2026-10-01T10:00:00.000Z',
  finished_at: null,
});

const fire = (event: Record<string, unknown>) =>
  act(() => {
    emitLive({ type: 'job_event', job_id: 5, user_id: 7, event: event as unknown as RunEvent });
  });

interface Server {
  posts: { url: string; body: unknown }[];
  release: () => void;
}

// A stand-in server whose detail answer is held until the test releases it, so
// events can arrive during the fetch.
function install(opts: { hold?: boolean; status?: string; failPost?: boolean } = {}): Server {
  const server: Server = { posts: [], release: () => {} };
  const gate = new Promise<void>(r => (server.release = r));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { method?: string; body?: string } = {}) => {
      const json = (data: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => data }) as Response;
      if (init.method === 'POST') {
        server.posts.push({ url, body: JSON.parse(init.body ?? '{}') });
        return opts.failPost ? json({ error: 'nope' }, false) : json({ job: job('waiting') });
      }
      if (url.startsWith('/api/computer/jobs?')) return json({ jobs: [] });
      if (url === '/api/computer/jobs/5') {
        if (opts.hold) await gate;
        return json({ job: job(opts.status ?? 'running'), executions: [], confirmations: [], result: null });
      }
      throw new Error(`unhandled fetch: ${url}`);
    }),
  );
  return server;
}

describe('useJobs', () => {
  it('queues events that arrive during the detail fetch and applies them after the seed', async () => {
    const server = install({ hold: true });
    const { result } = renderHook(() => useJobs());

    fire({ type: 'tool_call', execution_id: 1, tool: 'fs.list', decision: 'allow', detail: 'list' });
    fire({ type: 'tool_result', execution_id: 1, tool: 'fs.list', ok: true, text: 'a.txt' });
    expect(result.current.jobs[5]).toBeUndefined();

    server.release();
    await waitFor(() => expect(result.current.jobs[5]).toBeDefined());
    expect(result.current.jobs[5].steps).toEqual([
      { executionId: 1, tool: 'fs.list', detail: 'list', decision: 'allow', ok: true, text: 'a.txt' },
    ]);
    expect(result.current.activeJob?.job.id).toBe(5);
  });

  it('clears the confirmation and shows resuming after an answer, until the next status event', async () => {
    const server = install();
    const { result } = renderHook(() => useJobs());
    fire({ type: 'status', status: 'waiting' });
    await waitFor(() => expect(result.current.jobs[5]).toBeDefined());
    fire({ type: 'confirmation', confirmation_id: 3, tool: 'fs.delete', summary: 'delete x' });
    await waitFor(() => expect(result.current.jobs[5].confirmation).not.toBeNull());

    await act(() => result.current.confirmJob(5, 3));
    expect(server.posts).toEqual([{ url: '/api/computer/jobs/5/confirm', body: { confirmation_id: 3 } }]);
    expect(result.current.jobs[5].confirmation).toBeNull();
    expect(result.current.jobs[5].resuming).toBe(true);

    fire({ type: 'status', status: 'running' });
    await waitFor(() => expect(result.current.jobs[5].resuming).toBe(false));
  });

  it('leaves the confirmation in place when the answer fails', async () => {
    install({ failPost: true });
    const { result } = renderHook(() => useJobs());
    fire({ type: 'confirmation', confirmation_id: 3, tool: 'fs.delete', summary: 'delete x' });
    await waitFor(() => expect(result.current.jobs[5]?.confirmation).toEqual({ id: 3, summary: 'delete x' }));
    await act(() => result.current.denyJob(5, 3));
    expect(result.current.jobs[5].confirmation).not.toBeNull();
    expect(result.current.jobs[5].resuming).toBeFalsy();
  });
});

describe('useJobs skill proposals', () => {
  const proposed = {
    type: 'skill_proposed',
    version_id: 9,
    skill_id: 4,
    name: 'Rename files',
    is_new: true,
  };

  it('posts the accept or reject route for the proposal and clears it', async () => {
    const server = install();
    const { result } = renderHook(() => useJobs());
    fire(proposed);
    await waitFor(() => expect(result.current.jobs[5]?.proposal?.versionId).toBe(9));
    await act(() => result.current.acceptSkill(5, 9));
    expect(server.posts).toEqual([{ url: '/api/assistant/skills/4/versions/9/accept', body: {} }]);
    expect(result.current.jobs[5].proposal).toBeNull();

    fire(proposed);
    await waitFor(() => expect(result.current.jobs[5].proposal).not.toBeNull());
    await act(() => result.current.rejectSkill(5, 9));
    expect(server.posts[1].url).toBe('/api/assistant/skills/4/versions/9/reject');
    expect(result.current.jobs[5].proposal).toBeNull();
  });

  it('keeps the proposal when the request fails', async () => {
    install({ failPost: true });
    const { result } = renderHook(() => useJobs());
    fire(proposed);
    await waitFor(() => expect(result.current.jobs[5]?.proposal).toBeTruthy());
    await act(() => result.current.acceptSkill(5, 9));
    expect(result.current.jobs[5].proposal?.versionId).toBe(9);
  });

  it('ignores a version that is not the one on the card', async () => {
    const server = install();
    const { result } = renderHook(() => useJobs());
    fire(proposed);
    await waitFor(() => expect(result.current.jobs[5]?.proposal).toBeTruthy());
    await act(() => result.current.acceptSkill(5, 77));
    expect(server.posts).toEqual([]);
  });
});
