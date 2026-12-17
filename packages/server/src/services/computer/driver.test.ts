import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { AssistantJobRow } from '../../db/rows.js';
import { HttpError } from '../../util.js';
import type { ClaudeResult } from '../claude.js';
import { makeJob, makeUser } from '../../test/fixtures.js';
import { runAs } from '../builtinAgents.js';

const runClaude = vi.fn();
vi.mock('../claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: vi.fn(),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));

const { claudeDriver, SHIM_PATH, shimPath } = await import('./driver.js');

// Helper to set resourcesPath on the process object
function setResourcesPath(value: string | undefined): void {
  (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath = value;
}

function reply(result: Partial<ClaudeResult>) {
  const cancel = vi.fn();
  runClaude.mockReturnValueOnce({ pid: 77, promise: Promise.resolve({ ok: true, ...result }), cancel });
  return cancel;
}

const job = (over: Partial<AssistantJobRow> = {}) =>
  ({
    id: 9,
    user_id: 1,
    goal: 'g',
    token: 'tok-123',
    attempt: 1,
    model: '',
    claude_session_id: null,
    ...over,
  }) as AssistantJobRow;

beforeEach(() => runClaude.mockReset());

describe('the MCP config file', () => {
  it('is private, exists during the run, and is gone once the job finishes', async () => {
    const jobs = await import('./jobs.js');
    const u = makeUser();
    const made = makeJob(u.id, { status: 'running', token: 'tok-x' });
    reply({});
    claudeDriver.start(jobs.getJob(made.id)!, 'p', vi.fn());
    const file = runClaude.mock.calls[0][0].mcp.configFile as string;
    expect(fs.existsSync(file)).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    jobs.finishJob(made.id, { ok: true, resultText: 'FRIDAY_JOB_RESULT {"status":"done","summary":"ok"}' });
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('claudeDriver', () => {
  it('starts the first attempt on the operate agent with only the friday MCP server', async () => {
    const cancel = reply({ resultText: 'x', sessionId: 's1', costUsd: 0.5 });
    const events = vi.fn();
    const handle = claudeDriver.start(job(), 'the prompt', events);
    const opts = runClaude.mock.calls[0][0];
    expect(opts).toMatchObject({
      prompt: 'the prompt',
      model: runAs('assistant_operate').model,
      effort: runAs('assistant_operate').effort,
      allowedTools: [],
      mcp: { allowedTools: ['mcp__friday'] },
      maxTurns: 60,
      timeoutMs: 600000,
    });
    expect(opts.systemPrompt).toContain("You are Friday's operator");
    const config = JSON.parse(fs.readFileSync(opts.mcp.configFile, 'utf8'));
    expect(config.mcpServers.friday.env.FRIDAY_JOB_TOKEN).toBe('tok-123');
    expect(config.mcpServers.friday.args).toEqual([SHIM_PATH]);
    opts.onEvent({ type: 'text' });
    expect(events).toHaveBeenCalledWith({ type: 'text' });
    expect(handle.pid).toBe(77);
    expect(handle.cancel).toBe(cancel);
    expect(await handle.promise).toEqual({ ok: true, resultText: 'x', sessionId: 's1', costUsd: 0.5, error: null });
  });

  it('uses the deep agent from the second attempt, and a pinned model over the default', () => {
    reply({});
    claudeDriver.start(job({ attempt: 2 }), 'p', vi.fn());
    expect(runClaude.mock.calls[0][0]).toMatchObject({
      model: runAs('assistant_operate_deep').model,
      effort: runAs('assistant_operate_deep').effort,
    });
    reply({});
    claudeDriver.start(job({ model: 'haiku' }), 'p', vi.fn());
    expect(runClaude.mock.calls[1][0].model).toBe('haiku');
  });

  it('resumes the stored session with the message, and refuses without one', () => {
    reply({});
    claudeDriver.resume(job({ claude_session_id: 'sess-9' }), 'Confirmed: go ahead.', vi.fn());
    expect(runClaude.mock.calls[0][0]).toMatchObject({ resume: 'sess-9', prompt: 'Confirmed: go ahead.' });
    expect(() => claudeDriver.resume(job(), 'x', vi.fn())).toThrow(HttpError);
    expect(() => claudeDriver.resume(job(), 'x', vi.fn())).toThrow('this job has no session to resume');
  });

  it('maps a timeout to an error', async () => {
    reply({ ok: false, timedOut: true });
    const handle = claudeDriver.start(job(), 'p', vi.fn());
    expect(await handle.promise).toMatchObject({ ok: false, error: 'timed out', sessionId: null, costUsd: 0 });
  });
});

describe('shimPath', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('prefers the bundled shim in an installed app (FRIDAY_DESKTOP=1 with resourcesPath)', () => {
    vi.stubEnv('FRIDAY_DESKTOP', '1');
    const testResourcesPath = '/app/resources';
    setResourcesPath(testResourcesPath);

    const result = shimPath();
    expect(result).toBe(path.join(testResourcesPath, 'server', 'friday-computer-mcp.mjs'));
  });

  it('falls back to the development shim when FRIDAY_DESKTOP=1 but resourcesPath is unset', () => {
    vi.stubEnv('FRIDAY_DESKTOP', '1');
    setResourcesPath(undefined);

    const result = shimPath();
    expect(result).toBe(SHIM_PATH);
  });

  it('falls back to the development shim when not in desktop mode', () => {
    vi.stubEnv('FRIDAY_DESKTOP', '');
    setResourcesPath(undefined);

    const result = shimPath();
    expect(result).toBe(SHIM_PATH);
  });
});
