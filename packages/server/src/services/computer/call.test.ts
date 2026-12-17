import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { one, run } from '../../db.js';
import type { AssistantJobRow, ToolConfirmationRow, ToolExecutionRow } from '../../db/rows.js';
import { bus } from '../../sse.js';
import { makeJob, makeOwner, makeUser } from '../../test/fixtures.js';
import { install } from '../../test/computerTools.js';
import type { FakeHost } from '../../test/fakeHost.js';
import { z } from '../../validate.js';

vi.mock('../claude.js', () => ({
  runClaude: vi.fn(),
  killTree: vi.fn(),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));

const { callTool, toolListing } = await import('./call.js');
const jobs = await import('./jobs.js');
const stop = await import('./stop.js');
const registry = await import('./registry.js');

let host: FakeHost;
let events: { event: Record<string, unknown> }[] = [];
const onEvent = (e: { event: Record<string, unknown> }) => events.push(e);

const jobRow = (id: number) => one<AssistantJobRow>('SELECT * FROM assistant_jobs WHERE id = ?', id)!;
const executions = (jobId: number) =>
  one<{ n: number }>('SELECT COUNT(*) AS n FROM tool_executions WHERE job_id = ?', jobId)!.n;

beforeEach(() => {
  host = install();
  events = [];
  for (const t of ['tool_confirmations', 'tool_executions', 'assistant_jobs']) run(`DELETE FROM ${t}`);
  jobs._handles().clear();
  stop.clear();
  jobs.setDriver({
    start: () => ({ pid: 1, promise: new Promise(() => {}), cancel: () => {} }),
    resume: () => ({ pid: 1, promise: new Promise(() => {}), cancel: () => {} }),
  });
  bus.on('job_event', onEvent);
});

afterEach(() => {
  bus.off('job_event', onEvent);
  jobs.setDriver(null);
});

describe('toolListing', () => {
  it('lists every tool under its MCP name with the risk in the description', () => {
    const { tools } = toolListing();
    const shot = tools.find(t => t.name === 'screen_shot')!;
    expect(shot.description).toMatch(/^\[low\] /);
    expect(shot.inputSchema).toBeTypeOf('object');
    expect(tools.every(t => /^[a-zA-Z0-9_-]{1,64}$/.test(t.name))).toBe(true);
    expect(registry.getByAnyName('screen_shot')?.name).toBe('screen.shot');
    expect(registry.getByAnyName('screen.shot')?.name).toBe('screen.shot');
  });
});

describe('callTool', () => {
  it('answers an unknown tool and invalid input without auditing', async () => {
    const u = makeUser();
    const j = jobRow(makeJob(u.id).id);
    expect(await callTool(j, 'nope', {})).toEqual({
      content: [{ type: 'text', text: 'unknown tool nope' }],
      isError: true,
    });
    const bad = await callTool(j, 'ui_find', { max: 'x' });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.content)).toContain('invalid input for ui.find');
    expect(executions(j.id)).toBe(0);
  });

  it('runs an allowed tool, returns text and image, audits it and emits tool_call then tool_result', async () => {
    const u = makeUser();
    const j = jobRow(makeJob(u.id).id);
    host.answers['screen.shot'] = {
      data: '/9j/AAAA',
      mediaType: 'image/jpeg',
      width: 1568,
      height: 882,
      scale: 0.6125,
    };
    const out = await callTool(j, 'screen_shot', {});
    expect(out.isError).toBe(false);
    expect(out.content[0]).toMatchObject({ type: 'text' });
    expect(out.content[1]).toEqual({ type: 'image', data: '/9j/AAAA', mimeType: 'image/jpeg' });
    const row = one<ToolExecutionRow>('SELECT * FROM tool_executions WHERE job_id = ?', j.id)!;
    expect(row).toMatchObject({ tool: 'screen.shot', decision: 'allow', ok: 1 });
    expect(row.image_path).toBeTruthy();
    const types = events.map(e => e.event.type).filter(t => t === 'tool_call' || t === 'tool_result');
    expect(types).toEqual(['tool_call', 'tool_result']);
  });

  it('parks the job on a high-risk call, and runs the same call once after confirm', async () => {
    const u = makeUser();
    const j = jobRow(makeJob(u.id).id);
    const args = { path: 'definitely-missing-file.txt' };
    const first = await callTool(j, 'fs_delete', args);
    expect(first.isError).toBe(false);
    expect(JSON.stringify(first.content)).toContain('needs_confirmation: ');
    expect(jobRow(j.id).status).toBe('waiting');
    const conf = one<ToolConfirmationRow>('SELECT * FROM tool_confirmations WHERE job_id = ?', j.id)!;
    expect(conf.verdict).toBe('pending');

    jobs.confirm(j.id, conf.id, u);
    expect(jobRow(j.id).status).toBe('running');
    const second = await callTool(jobRow(j.id), 'fs_delete', args);
    expect(JSON.stringify(second.content)).not.toContain('needs_confirmation');
    expect(one<ToolConfirmationRow>('SELECT * FROM tool_confirmations WHERE id = ?', conf.id)!.verdict).toBe('used');

    const third = await callTool(jobRow(j.id), 'fs_delete', args);
    expect(JSON.stringify(third.content)).toContain('needs_confirmation: ');
  });

  it('closes the parked audit row on a confirmed call instead of opening a second one', async () => {
    const u = makeOwner();
    const j = jobRow(makeJob(u.id).id);
    const file = path.join(os.tmpdir(), `friday-call-test-${Date.now()}.txt`);
    fs.writeFileSync(file, 'x');
    const args = { path: file };
    await callTool(j, 'fs_delete', args);
    const parked = one<ToolExecutionRow>('SELECT * FROM tool_executions WHERE job_id = ?', j.id)!;
    expect(parked.decision).toBe('confirm');
    expect(parked.finished_at).toBeNull();
    const conf = one<ToolConfirmationRow>('SELECT * FROM tool_confirmations WHERE job_id = ?', j.id)!;
    jobs.confirm(j.id, conf.id, u);
    events = [];
    await callTool(jobRow(j.id), 'fs_delete', args);

    expect(executions(j.id)).toBe(1);
    const row = one<ToolExecutionRow>('SELECT * FROM tool_executions WHERE id = ?', parked.id)!;
    expect(row.decision).toBe('allow');
    expect(row.ok).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
    expect(row.finished_at).not.toBeNull();
    expect(events.filter(e => e.event.type === 'tool_call').map(e => e.event.execution_id)).toEqual([parked.id]);
  });

  it('refuses everything once stopped', async () => {
    const u = makeUser();
    const j = jobRow(makeJob(u.id).id);
    stop.halt('panic');
    const out = await callTool(j, 'screen_shot', {});
    expect(out).toEqual({ content: [{ type: 'text', text: 'refused: stopped: panic' }], isError: true });
    expect(one<ToolExecutionRow>('SELECT * FROM tool_executions WHERE job_id = ?', j.id)).toMatchObject({
      decision: 'refused',
      ok: 0,
    });
  });

  it('refuses a call when a stop lands between the decision and the run', async () => {
    const u = makeUser();
    const j = jobRow(makeJob(u.id).id);
    const ran = vi.fn();
    registry.register({
      name: 'probe.slow',
      description: 'a tool whose target lookup is when the stop lands',
      risk: 'low',
      input: z.object({}),
      describeTarget: async () => {
        stop.halt('panic');
        return null;
      },
      run: async () => {
        ran();
        return { text: 'should not happen' };
      },
    });
    const out = await callTool(j, 'probe_slow', {});
    expect(out).toEqual({ content: [{ type: 'text', text: 'refused: stopped: panic' }], isError: true });
    expect(ran).not.toHaveBeenCalled();
    expect(one<ToolExecutionRow>('SELECT * FROM tool_executions WHERE job_id = ?', j.id)).toMatchObject({
      decision: 'refused',
      ok: 0,
    });
  });

  it('records the effective risk of a call whose risk depends on its input', async () => {
    const u = makeUser();
    const j = jobRow(makeJob(u.id).id);
    host.answers['app.open'] = { ok: true };
    await callTool(j, 'app_open', { name: 'notepad' });
    await callTool(j, 'app_open', { name: 'powershell', args: ['-c', 'x'] });
    const rows = events.filter(e => e.event.type === 'tool_call').map(e => e.event.risk);
    expect(rows).toEqual(['low', 'high']);
    expect(
      one<ToolExecutionRow>("SELECT * FROM tool_executions WHERE job_id = ? AND decision = 'confirm'", j.id)?.risk,
    ).toBe('high');
  });

  it('turns a throwing tool into an error result and an audit row', async () => {
    const u = makeUser();
    const j = jobRow(makeJob(u.id).id);
    registry.register({
      name: 'test.boom',
      description: 'always throws',
      risk: 'low',
      input: z.object({}),
      run: async () => {
        throw new Error('kaboom');
      },
    });
    const out = await callTool(j, 'test_boom', {});
    expect(out).toEqual({ content: [{ type: 'text', text: 'test.boom failed: kaboom' }], isError: true });
    expect(one<ToolExecutionRow>('SELECT * FROM tool_executions WHERE job_id = ?', j.id)).toMatchObject({
      ok: 0,
      output: 'kaboom',
    });
    const results = events.map(e => e.event).filter(e => e.type === 'tool_result');
    expect(results[0]).toMatchObject({ ok: false, text: 'kaboom' });
  });
});
