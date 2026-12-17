import { describe, it, expect } from 'vitest';
import type { AssistantJob, AssistantJobDetail, ToolConfirmation, ToolExecution } from '@friday/shared';
import {
  applyJobEvent,
  fromDetail,
  shownJob,
  shownJobExpiresIn,
  toolLabel,
  FINISHED_CARD_MS,
  type JobState,
} from './jobs';

const job = (over: Partial<AssistantJob> = {}): AssistantJob => ({
  id: 5,
  user_id: 7,
  session_id: null,
  project_id: null,
  goal: 'tidy the desktop',
  status: 'running',
  model: '',
  attempt: 1,
  summary: '',
  cost_usd: 0,
  created_at: '2026-10-01T10:00:00.000Z',
  updated_at: '2026-10-01T10:00:00.000Z',
  finished_at: null,
  ...over,
});

const state = (over: Partial<JobState> = {}): JobState => ({
  job: job(),
  steps: [],
  confirmation: null,
  retry: 0,
  ...over,
});

const step = (tool: string, ok: boolean | null = null) => ({
  tool,
  detail: `${tool} detail`,
  decision: 'allow' as const,
  ok,
  text: '',
});

describe('applyJobEvent', () => {
  it('sets the status, and clears the confirmation once the job is running again', () => {
    const waiting = applyJobEvent(state({ confirmation: { id: 1, summary: 's' } }), {
      type: 'status',
      status: 'waiting',
    });
    expect(waiting.job.status).toBe('waiting');
    expect(waiting.confirmation).toEqual({ id: 1, summary: 's' });
    const running = applyJobEvent(waiting, { type: 'status', status: 'running' });
    expect(running.job.status).toBe('running');
    expect(running.confirmation).toBeNull();
  });

  it('pushes a step for a tool_call with ok unknown', () => {
    const next = applyJobEvent(state(), {
      type: 'tool_call',
      tool: 'fs.list',
      risk: 'low',
      decision: 'allow',
      detail: 'list the desktop',
    });
    expect(next.steps).toEqual([
      { tool: 'fs.list', detail: 'list the desktop', decision: 'allow', ok: null, text: '' },
    ]);
  });

  it('ignores a tool_call whose execution is already a step', () => {
    const call = { type: 'tool_call', execution_id: 9, tool: 'fs.list', decision: 'allow', detail: 'd' };
    const once = applyJobEvent(state(), call);
    expect(once.steps).toHaveLength(1);
    expect(applyJobEvent(once, call)).toBe(once);
    expect(applyJobEvent(once, { ...call, execution_id: 10 }).steps).toHaveLength(2);
  });

  it('settles the last open step of that tool on a tool_result', () => {
    const before = state({ steps: [step('fs.list', true), step('fs.read'), step('fs.list')] });
    const next = applyJobEvent(before, { type: 'tool_result', tool: 'fs.list', ok: false, text: 'denied' });
    expect(next.steps.map(s => s.ok)).toEqual([true, null, false]);
    expect(next.steps[2].text).toBe('denied');
    expect(applyJobEvent(before, { type: 'tool_result', tool: 'clipboard.get', ok: true, text: '' })).toBe(before);
  });

  it('records the confirmation, the summary and the second attempt', () => {
    const asked = applyJobEvent(state(), {
      type: 'confirmation',
      confirmation_id: 3,
      tool: 'fs.delete',
      summary: 'delete x',
    });
    expect(asked.confirmation).toEqual({ id: 3, summary: 'delete x' });
    expect(applyJobEvent(asked, { type: 'summary', summary: 'All done' }).job.summary).toBe('All done');
    const retried = applyJobEvent(state({ steps: [step('fs.list', true)] }), {
      type: 'retry',
      attempt: 2,
      prior: 'why',
    });
    expect(retried.retry).toBe(2);
    expect(retried.steps).toEqual([]);
  });

  it('returns the same state for an event type it does not show', () => {
    const s = state();
    for (const type of ['segment', 'text', 'text_delta', 'tool', 'result', 'init'])
      expect(applyJobEvent(s, { type })).toBe(s);
  });
});

describe('fromDetail', () => {
  it('maps executions to steps and keeps the pending confirmation', () => {
    const exec = (over: Partial<ToolExecution>): ToolExecution => ({
      id: 1,
      job_id: 5,
      tool: 'fs.list',
      risk: 'low',
      decision: 'allow',
      reason: '',
      input: { path: 'C:/Desktop' },
      output: 'a.txt',
      image_path: null,
      ok: true,
      duration_ms: 4,
      confirmation_id: null,
      finished_at: null,
      created_at: '2026-10-01T10:00:00.000Z',
      ...over,
    });
    const conf = (over: Partial<ToolConfirmation>): ToolConfirmation => ({
      id: 3,
      job_id: 5,
      tool: 'fs.delete',
      input: {},
      summary: 'delete a.txt',
      verdict: 'pending',
      decided_by: null,
      created_at: '2026-10-01T10:00:00.000Z',
      decided_at: null,
      ...over,
    });
    const detail: AssistantJobDetail = {
      job: job({ status: 'waiting', attempt: 2 }),
      executions: [exec({}), exec({ id: 2, tool: 'fs.delete', decision: 'confirm', ok: null, output: '' })],
      confirmations: [conf({ id: 2, verdict: 'allowed' }), conf({})],
      result: null,
    };
    const s = fromDetail(detail);
    expect(s.steps).toEqual([
      { executionId: 1, tool: 'fs.list', detail: 'path: C:/Desktop', decision: 'allow', ok: true, text: 'a.txt' },
      { executionId: 2, tool: 'fs.delete', detail: 'path: C:/Desktop', decision: 'confirm', ok: null, text: '' },
    ]);
    expect(s.confirmation).toEqual({ id: 3, summary: 'delete a.txt' });
    expect(s.retry).toBe(2);
  });
});

describe('toolLabel', () => {
  it('drops the family prefix', () => {
    expect(toolLabel('clipboard.set')).toBe('set');
    expect(toolLabel('plain')).toBe('plain');
  });
});

describe('resuming', () => {
  it('is cleared by a status change or a new confirmation, and kept by a waiting status', () => {
    const s = state({ resuming: true });
    expect(applyJobEvent(s, { type: 'status', status: 'waiting' }).resuming).toBe(true);
    expect(applyJobEvent(s, { type: 'status', status: 'running' }).resuming).toBe(false);
    expect(applyJobEvent(s, { type: 'confirmation', confirmation_id: 4, summary: 'x' }).resuming).toBe(false);
  });
});

describe('shownJob', () => {
  const now = Date.parse('2026-10-01T10:05:00.000Z');
  const ended = (id: number, secondsAgo: number, status: AssistantJob['status'] = 'done') =>
    state({
      job: job({ id, status, updated_at: new Date(now - secondsAgo * 1000).toISOString(), summary: 'moved files' }),
    });

  it('prefers the active job, whatever else finished recently', () => {
    const jobs = { 1: ended(1, 5), 2: state({ job: job({ id: 2 }) }) };
    expect(shownJob(jobs, now)?.job.id).toBe(2);
  });

  it('keeps the latest finished job for a minute, then lets it go', () => {
    const jobs = { 1: ended(1, 50), 2: ended(2, 20) };
    expect(shownJob(jobs, now)?.job.id).toBe(2);
    expect(shownJobExpiresIn(shownJob(jobs, now), now)).toBe(FINISHED_CARD_MS - 20_000);
    expect(shownJob(jobs, now + 41_000)).toBeNull();
  });

  it('stamps updated_at when a status event arrives, so a job that just ended counts as fresh', () => {
    const next = applyJobEvent(state(), { type: 'status', status: 'done', ts: '2026-10-01T10:04:30.000Z' });
    expect(next.job.updated_at).toBe('2026-10-01T10:04:30.000Z');
    expect(shownJob({ 5: next }, now)?.job.id).toBe(5);
  });
});

describe('skill proposals', () => {
  it('skill_proposed puts the proposal on the job, and skill_accepted takes it off', () => {
    const proposed = applyJobEvent(state(), {
      type: 'skill_proposed',
      version_id: 9,
      skill_id: 4,
      name: 'Rename files',
      is_new: true,
    });
    expect(proposed.proposal).toEqual({ versionId: 9, skillId: 4, name: 'Rename files', isNew: true });
    expect(applyJobEvent(proposed, { type: 'skill_accepted', version_id: 9 }).proposal).toBeNull();
  });

  it('ignores a skill_proposed with no ids', () => {
    const s = state();
    expect(applyJobEvent(s, { type: 'skill_proposed', name: 'x' })).toBe(s);
  });
});

describe('skill_proposed freshness', () => {
  it('restarts the card window so the chip can be seen', () => {
    const old = state({ job: job({ status: 'done', updated_at: '2026-10-01T10:00:00.000Z' }) });
    const next = applyJobEvent(old, {
      type: 'skill_proposed',
      version_id: 9,
      skill_id: 4,
      name: 'x',
      is_new: true,
      ts: '2026-10-01T10:04:30.000Z',
    });
    expect(next.job.updated_at).toBe('2026-10-01T10:04:30.000Z');
    expect(shownJob({ 5: next }, Date.parse('2026-10-01T10:05:00.000Z'))?.job.id).toBe(5);
  });
});
