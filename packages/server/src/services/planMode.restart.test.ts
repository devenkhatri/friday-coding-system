import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it, expect, afterEach } from 'vitest';
import { insert, run } from '../db.js';
import { PROJECTS_DIR, PLANS_DIR } from '../env.js';
import { nowIso } from '../util.js';
import { pidAlive, killTree } from './claude.js';

// Task #37 regression test: Blueprints used to get marked stopped/rejected on a
// plain server restart, even though nobody clicked the stop button. claude.ts spawns
// the underlying `claude` CLI process detached and unref'd specifically "so the
// session must not keep the server alive, nor die with it" (see claude.ts:8-11) - the
// process is designed to outlive a Friday restart. This is not a mock of that
// behaviour: it spawns a real, independent long-lived child process to stand in for
// that still-alive CLI process, the same way `claude.ts` spawns and unrefs its own
// child, and persists its pid/outFile onto the session the same way claudeTurn() does
// for a real turn - so recoverOrphanPlans() takes the actual reattach branch, not the
// no-process-recorded fallback.
//
// planMode.recoverOrphanPlans() runs on every boot (see index.ts). Before this fix it
// unconditionally flipped any 'running' plan session to 'error', on the assumption
// that a session left 'running' means a crash and the child is gone - which is false
// here: nothing crashed, the server just restarted, same as it would for a routine
// deploy. The test proves the process the reply depends on is still alive at the
// moment recovery runs, then shows the session is reattached and kept alive instead
// of being rejected.

const planMode = await import('./planMode.js');

let seq = 0;

function seedProject(): { projectId: number } {
  const now = nowIso();
  const dir = `plan-restart-${++seq}`;
  const projectDir = path.join(PROJECTS_DIR, dir);
  const repoPath = path.join(projectDir, 'repo');
  fs.mkdirSync(repoPath, { recursive: true });
  const projectId = insert('projects', { name: dir, dir, created_by: null, created_at: now });
  insert('repos', {
    project_id: projectId,
    name: 'repo',
    path: repoPath,
    default_branch: 'main',
    has_remote: 0,
    created_at: now,
  });
  return { projectId };
}

const spawnedPids: number[] = [];

function spawnLongLivedDetachedProcess(): number {
  // Mirrors claude.ts's runClaude spawn exactly: detached + unref, so it survives
  // this test process the same way a real `claude` CLI turn survives a server
  // restart.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  const pid = child.pid!;
  spawnedPids.push(pid);
  return pid;
}

afterEach(() => {
  while (spawnedPids.length) killTree(spawnedPids.pop());
});

// Real time, not fake timers: runClaude's attach mode polls the outFile/pid on an
// 800ms interval (see claude.ts), and faking that would stop testing the actual
// reattach code path.
async function waitUntilSettled(sessionId: number, timeoutMs = 6000): Promise<{ status: string }> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const detail = planMode.getSessionDetail(sessionId);
    if (detail.session.status !== 'running') return detail.session;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`session ${sessionId} never settled out of 'running'`);
}

describe('a server restart must not stop or reject an in-flight Blueprint (task #37)', () => {
  it('does not mark a Blueprint as errored/interrupted on restart while its turn process is still alive', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    insert('plan_messages', { session_id: session.id, role: 'user', content: 'a plan', created_at: nowIso() });

    // Stand-in for the real `claude` CLI turn: still running at the moment the
    // server comes back up, exactly as claude.ts's detached+unref design intends.
    const pid = spawnLongLivedDetachedProcess();
    expect(pidAlive(pid)).toBe(true);
    const outFile = path.join(PLANS_DIR, `restart-test-${session.id}.jsonl`);
    // Mirrors what claudeTurn() persists before starting a real turn: the pid and
    // outFile a boot-time sweep needs to tell "still running" from "crashed".
    run(
      'UPDATE plan_sessions SET status = ?, pid = ?, out_file = ?, attempt_started_at = ? WHERE id = ?',
      'running',
      pid,
      outFile,
      nowIso(),
      session.id,
    );

    // Simulate the server restart's boot-time recovery sweep (index.ts calls this
    // unconditionally on every boot).
    planMode.recoverOrphanPlans();

    // The turn's process genuinely never crashed or exited - a real user did not
    // touch the stop button, and nothing failed. recoverOrphanPlans must reattach
    // to it instead of assuming it's gone, which it does synchronously: the
    // session is still 'running' right after the sweep, not flipped to 'idle'
    // (the no-process-recorded fallback) or 'error' (the old, buggy behavior).
    expect(pidAlive(pid)).toBe(true);
    const midFlight = planMode.getSessionDetail(session.id);
    expect(midFlight.session.status).toBe('running');
    // Reattached, not steerable: this handle has the pid but no stdin (see
    // claude.ts), so a message typed now must be refused, with the restart
    // explained, rather than silently swallowed or sent nowhere.
    expect(midFlight.session.live).toBe(false);
    expect(() => planMode.sendMessage(session.id, 'still there?')).toThrow(/restart/);

    // Let the reattached turn settle instead of leaking it past this test: cancel
    // it the same way a real stop-button click would, then wait for runClaude's
    // attach-mode poll to notice the process is gone and resolve.
    planMode.cancelMessage(session.id);
    const settled = await waitUntilSettled(session.id);
    expect(settled.status).toBe('idle');
    // Vitest's own default is 5s, under waitUntilSettled's 6s budget, so a slow
    // run - the attach poll is on an 800ms interval and the whole suite shares
    // one machine - failed here as a bare harness timeout rather than on
    // anything this test is about. waitUntilSettled is what decides; this only
    // has to stay clear of it.
  }, 20_000);
});
