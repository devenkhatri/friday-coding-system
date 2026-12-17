import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';

// The doctor's MCP row reads the last health probe, and the first report after
// boot is computed before any probe has landed. These tests pin the one-off
// recompute that replaces that placeholder, with the CLI checks stubbed the same
// way doctor.test.ts stubs them.
const spawnSyncMock = vi.fn(() => ({ status: 0, stdout: 'ok', stderr: '' }));
const execFileMock = vi.fn((...args: unknown[]) => {
  const cb = args[args.length - 1];
  if (typeof cb === 'function') (cb as (err: null, stdout: string, stderr: string) => void)(null, '', '');
});
vi.mock('node:child_process', () => ({ spawnSync: spawnSyncMock, execFile: execFileMock }));

// Like the real probe, the result becomes known only when the promise settles,
// never synchronously inside the call.
let known = new Map<string, string>();
const health = vi.fn(() =>
  Promise.resolve().then(() => {
    known = new Map([['linear', 'connected']]);
    return known;
  }),
);
vi.mock('./mcp.js', () => ({
  machineServers: () => [{ name: 'linear', source: 'this machine', transport: 'http' }],
  healthNow: () => known,
  health,
}));

const tick = () => new Promise(r => setTimeout(r, 0));
const mcpDetail = (report: { checks: { id: string; detail: string }[] }) =>
  report.checks.find(c => c.id === 'mcp')?.detail ?? '';

beforeEach(() => {
  vi.resetModules();
  known = new Map();
  health.mockClear();
});

test('the first report after boot is recomputed once the MCP probe lands', async () => {
  const { getCachedDoctor } = await import('./doctor.js');

  const first = getCachedDoctor();
  assert.match(mcpDetail(first), /Not checked yet/, 'before the probe, the row says so');

  await tick();
  const second = getCachedDoctor();
  assert.notEqual(second, first, 'the placeholder report was replaced without a timer tick');
  assert.match(mcpDetail(second), /Connected: linear/, 'and the recomputed row reads the probe result');

  await tick();
  assert.equal(getCachedDoctor(), second, 'the follow-up happens once, not on every probe');
  // runDoctor kicks the probe off on each compute (two computes), plus the one follow-up wait.
  assert.equal(health.mock.calls.length, 3);
});

test('a probe that changes nothing does not loop', async () => {
  health.mockImplementation(() => Promise.resolve(known));
  const { getCachedDoctor } = await import('./doctor.js');

  const first = getCachedDoctor();
  await tick();
  const second = getCachedDoctor();
  assert.notEqual(second, first, 'one recompute, so a later probe result is picked up');
  await tick();
  assert.equal(getCachedDoctor(), second, 'and no more: an empty result does not re-arm the follow-up');
  assert.equal(health.mock.calls.length, 3);
});
