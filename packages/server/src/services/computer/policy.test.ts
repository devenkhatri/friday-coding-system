import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { JobStatus, ToolRisk } from '@friday/shared';
import { run } from '../../db.js';
import { z } from '../../validate.js';
import { makeUser } from '../../test/fixtures.js';
import { HttpError } from '../../util.js';

vi.mock('../claude.js', () => ({
  runClaude: vi.fn(),
  killTree: vi.fn(),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));

const { NullHost } = await import('./host.js');
const { DEFAULT_POLICY, decide, policyFor, setPolicy, summarize } = await import('./policy.js');
const stop = await import('./stop.js');
type AnyTool = import('./registry.js').AnyTool;

function tool(risk: ToolRisk, target?: string | Error): AnyTool {
  return {
    name: 'ui.click',
    description: 'click',
    risk,
    input: z.object({}).loose(),
    describeTarget:
      target === undefined
        ? undefined
        : async () => {
            if (target instanceof Error) throw target;
            return target;
          },
    run: async () => ({ text: 'ok' }),
  };
}

beforeEach(() => {
  for (const t of ['assistant_jobs', 'tool_executions', 'settings']) run(`DELETE FROM ${t}`);
  stop.clear();
});

interface Row {
  name: string;
  risk: ToolRisk;
  medium: 'auto' | 'ask';
  status: JobStatus;
  halted: boolean;
  target?: string | Error;
  expected: 'allow' | 'confirm' | 'refused';
}

const rows: Row[] = [
  { name: 'low auto running', risk: 'low', medium: 'auto', status: 'running', halted: false, expected: 'allow' },
  {
    name: 'low, target Send',
    risk: 'low',
    medium: 'auto',
    status: 'running',
    halted: false,
    target: 'Send',
    expected: 'confirm',
  },
  {
    name: 'low, target Cancel',
    risk: 'low',
    medium: 'auto',
    status: 'running',
    halted: false,
    target: 'Cancel',
    expected: 'allow',
  },
  { name: 'medium auto', risk: 'medium', medium: 'auto', status: 'running', halted: false, expected: 'allow' },
  { name: 'medium ask', risk: 'medium', medium: 'ask', status: 'running', halted: false, expected: 'confirm' },
  { name: 'high', risk: 'high', medium: 'auto', status: 'running', halted: false, expected: 'confirm' },
  { name: 'waiting job', risk: 'low', medium: 'auto', status: 'waiting', halted: false, expected: 'refused' },
  { name: 'halted', risk: 'low', medium: 'auto', status: 'running', halted: true, expected: 'refused' },
  { name: 'halted beats high', risk: 'high', medium: 'auto', status: 'running', halted: true, expected: 'refused' },
  {
    name: 'describeTarget throws',
    risk: 'low',
    medium: 'auto',
    status: 'running',
    halted: false,
    target: new Error('x'),
    expected: 'allow',
  },
];

describe('summarize', () => {
  it('redacts a secret in the input before truncating', () => {
    const token = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    const text = summarize(tool('high'), { text: `push with ${token}` }, null);
    expect(text).not.toContain(token);
    expect(text).toContain('ui.click');
  });
});

describe('decide', () => {
  it.each(rows)('$name -> $expected', async r => {
    const user = makeUser();
    setPolicy(user.id, { medium: r.medium });
    if (r.halted) stop.halt('test stop');
    const d = await decide(
      tool(r.risk, r.target),
      {},
      {
        jobId: 1,
        userId: user.id,
        projectId: null,
        host: new NullHost(),
        status: r.status,
      },
    );
    expect(d.kind).toBe(r.expected);
  });

  it('explains a refusal and summarizes a confirmation', async () => {
    const user = makeUser();
    const ctx = { jobId: 1, userId: user.id, projectId: null, host: new NullHost() };
    const waiting = await decide(tool('low'), {}, { ...ctx, status: 'waiting' });
    expect(waiting).toEqual({ kind: 'refused', reason: 'job is waiting' });
    const confirm = await decide(tool('high', 'Delete all'), {}, { ...ctx, status: 'running' });
    expect(confirm).toEqual({ kind: 'confirm', summary: 'ui.click on "Delete all"' });
    stop.halt('user pressed stop');
    const halted = await decide(tool('low'), {}, { ...ctx, status: 'running' });
    expect(halted).toEqual({ kind: 'refused', reason: 'stopped: user pressed stop' });
  });
});

describe('summarize', () => {
  it('falls back to the input and truncates to 200 characters', () => {
    expect(summarize(tool('low'), { a: 1 }, null)).toBe('ui.click {"a":1}');
    expect(summarize(tool('low'), { a: 'x'.repeat(500) }, null).length).toBeLessThan(230);
  });
});

describe('policy storage', () => {
  it('defaults, round-trips, and rejects a bad value', () => {
    const user = makeUser();
    expect(policyFor(user.id)).toEqual(DEFAULT_POLICY);
    expect(setPolicy(user.id, { medium: 'ask' })).toEqual({ medium: 'ask' });
    expect(policyFor(user.id)).toEqual({ medium: 'ask' });
    expect(() => setPolicy(user.id, { medium: 'never' as 'ask' })).toThrow(HttpError);
    try {
      setPolicy(user.id, { medium: 'never' as 'ask' });
    } catch (err) {
      expect((err as HttpError).status).toBe(400);
    }
  });

  it('falls back on an unknown stored medium', () => {
    const user = makeUser();
    run('INSERT INTO settings (key, value) VALUES (?, ?)', `computer_policy:${user.id}`, '{"medium":"weird"}');
    expect(policyFor(user.id)).toEqual(DEFAULT_POLICY);
  });
});
