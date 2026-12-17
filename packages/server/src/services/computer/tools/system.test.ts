import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { makeOwner, makeProject } from '../../../test/fixtures.js';
import { call as callAs, install } from '../../../test/computerTools.js';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let ownerId = 0;
const call = (name: string, input: Record<string, unknown> = {}) => callAs(name, input, ownerId);
let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-exec-'));
  makeProject({ dir });
  ownerId = makeOwner().id;
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  install();
});

describe('system.exec', () => {
  it('returns the exit code and output', async () => {
    const out = await call('system.exec', { command: `node -e "console.log('hi')"`, cwd: dir });
    expect(out.text).toContain('exit 0');
    expect(out.text).toContain('hi');
  });

  it('reports a failing exit code', async () => {
    const out = await call('system.exec', { command: 'node -e "process.exit(3)"', cwd: dir });
    expect(out.text.startsWith('exit 3')).toBe(true);
  });

  // What this is about is the two behaviours, not the clock: the call comes
  // back on the timeout rather than waiting for the child, and the child is
  // really gone afterwards. Both numbers below are therefore generous. The
  // whole suite runs in parallel, so neither the time Windows takes to get a
  // shell and a node up (which has to be over before the child can print its
  // pid) nor the event-loop delay the resolve lands in is bounded by anything
  // this test controls - and a tight budget for either only ever fails for a
  // reason that has nothing to do with system.exec.
  //
  // The sharp assertion is the "(killed after ...)" note: only the timeout
  // branch writes it, so a child that closed on its own could never produce it.
  const TIMEOUT_MS = 3000;
  const CHILD_MS = 30_000;

  it('kills a command that outlives its timeout and does not wait for it', { timeout: 45_000 }, async () => {
    const t0 = Date.now();
    const out = await call('system.exec', {
      command: `node -e "console.log(process.pid);setTimeout(()=>{},${CHILD_MS})"`,
      cwd: dir,
      timeout_ms: TIMEOUT_MS,
    });
    // Anything under half the child's own life is proof the call did not wait
    // for it; waiting would have cost the full CHILD_MS.
    expect(Date.now() - t0).toBeLessThan(CHILD_MS / 2);
    expect(out.text).toContain(`(killed after ${TIMEOUT_MS} ms)`);
    const pid = Number(/(\d+)\r?\n/.exec(out.text)?.[1]);
    expect(pid).toBeGreaterThan(0);
    // The kill lands asynchronously: poll for the process to go instead of guessing a delay.
    for (let waited = 0; alive(pid) && waited < 5000; waited += 100) await new Promise(r => setTimeout(r, 100));
    expect(alive(pid)).toBe(false);
  });

  it('refuses a cwd outside the roots', async () => {
    const outside = path.join(path.parse(os.homedir()).root, 'friday-not-allowed');
    await expect(call('system.exec', { command: 'echo x', cwd: outside })).rejects.toMatchObject({ status: 403 });
  });
});
