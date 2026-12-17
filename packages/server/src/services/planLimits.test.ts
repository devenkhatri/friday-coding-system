import { test, afterEach, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPlanLimits, clearPlanLimitsCache } from './planLimits.js';

// A trimmed copy of what api.anthropic.com/api/oauth/usage returns for a Max login.
const USAGE_RESPONSE = {
  limits: [
    { kind: 'session', group: 'session', percent: 4, resets_at: '2026-08-28T15:10:00Z', scope: null },
    { kind: 'weekly_all', group: 'weekly', percent: 74, resets_at: '2026-08-31T00:00:00Z', scope: null },
    {
      kind: 'weekly_scoped',
      group: 'weekly',
      percent: 35,
      resets_at: '2026-08-31T00:00:00Z',
      scope: { model: { id: null, display_name: 'Fable' } },
    },
  ],
};

const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;

function withLogin(oauth: Record<string, unknown> | null): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-limits-'));
  process.env.CLAUDE_CONFIG_DIR = dir;
  if (oauth) fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: oauth }));
}

const validLogin = { accessToken: 'sk-ant-oat-test', expiresAt: Date.now() + 3_600_000, subscriptionType: 'max' };

function stubUsage(body: unknown, status = 200): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async () => ({ ok: status < 400, status, json: async () => body }) as unknown as Response);
  vi.stubGlobal('fetch', mock);
  return mock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  clearPlanLimitsCache();
  if (originalConfigDir) process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
});

test('normalizes the session, weekly, and model-scoped limits into percentage buckets', async () => {
  withLogin(validLogin);
  stubUsage(USAGE_RESPONSE);

  const limits = await getPlanLimits();
  assert.equal(limits.unavailable, null);
  assert.equal(limits.plan, 'max');
  assert.deepEqual(
    limits.buckets.map(b => [b.id, b.label, b.percent]),
    [
      ['session', 'Session (5h)', 4],
      ['weekly_all', 'Weekly (all models)', 74],
      ['weekly_fable', 'Weekly (Fable)', 35],
    ],
  );
  assert.equal(limits.buckets[0].resets_at, '2026-08-28T15:10:00Z');
});

test('drops limit kinds it does not recognise rather than guessing at a label', async () => {
  withLogin(validLogin);
  stubUsage({
    limits: [...USAGE_RESPONSE.limits, { kind: 'something_new', percent: 12, resets_at: null, scope: null }],
  });

  const limits = await getPlanLimits();
  assert.deepEqual(
    limits.buckets.map(b => b.id),
    ['session', 'weekly_all', 'weekly_fable'],
  );
});

test('reports why there is no percentage when this machine has no claude login', async () => {
  withLogin(null);
  const fetchMock = stubUsage(USAGE_RESPONSE);

  const limits = await getPlanLimits();
  assert.deepEqual(limits.buckets, []);
  assert.match(limits.unavailable ?? '', /no claude login/);
  assert.equal(fetchMock.mock.calls.length, 0);
});

test('reports an expired login instead of spending a request on it', async () => {
  withLogin({ ...validLogin, expiresAt: Date.now() - 1000 });
  const fetchMock = stubUsage(USAGE_RESPONSE);

  const limits = await getPlanLimits();
  assert.match(limits.unavailable ?? '', /expired/);
  assert.equal(fetchMock.mock.calls.length, 0);
});

test('reports an account that has no percentage-based limits', async () => {
  withLogin(validLogin);
  stubUsage({ limits: [] });

  const limits = await getPlanLimits();
  assert.deepEqual(limits.buckets, []);
  assert.match(limits.unavailable ?? '', /does not report percentage-based limits/);
});

test('surfaces an Anthropic error without dropping the plan it knows', async () => {
  withLogin(validLogin);
  stubUsage({}, 500);

  const limits = await getPlanLimits();
  assert.equal(limits.plan, 'max');
  assert.deepEqual(limits.buckets, []);
  assert.match(limits.unavailable ?? '', /returned 500/);
});

test('sends the login as a bearer token and caches the answer for a minute', async () => {
  withLogin(validLogin);
  const fetchMock = stubUsage(USAGE_RESPONSE);

  const [first, second] = await Promise.all([getPlanLimits(), getPlanLimits()]);
  await getPlanLimits();

  assert.equal(fetchMock.mock.calls.length, 1);
  assert.deepEqual(first, second);
  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  assert.equal(url, 'https://api.anthropic.com/api/oauth/usage');
  assert.equal((init.headers as Record<string, string>).authorization, `Bearer ${validLogin.accessToken}`);
});
