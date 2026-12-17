import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { many, update } from '../../db.js';
import { DATA_DIR } from '../../env.js';
import { nowIso } from '../../util.js';
import { killTree } from '../claude.js';
import { currentBrowser } from './browser.js';
import { currentHost } from './host.js';

// The stop. The flag is module state, deliberately not persisted: a restart clears it.

let haltedReason: string | null = null;

export function halted(): string | null {
  return haltedReason;
}

// jobs.ts registers this so halting can cancel handles and tell the owners without
// stop.ts importing it (that would be an import cycle).
let haltHook: (jobIds: number[]) => void = () => {};

export function setHaltHook(fn: (jobIds: number[]) => void): void {
  haltHook = fn;
}

export function halt(reason: string): { jobs: number; pids: number[] } {
  haltedReason = reason.trim() ? reason : 'stopped';
  const rows = many<{ id: number; pid: number | null }>(
    "SELECT id, pid FROM assistant_jobs WHERE status IN ('running','waiting')",
  );
  const pids: number[] = [];
  for (const row of rows) {
    if (row.pid) {
      try {
        killTree(row.pid);
        pids.push(row.pid);
      } catch {
        // one failing kill must not keep the other jobs from being stopped
      }
    }
    const now = nowIso();
    update('assistant_jobs', row.id, { status: 'stopped', finished_at: now, updated_at: now });
  }
  try {
    haltHook(rows.map(r => r.id));
  } catch {
    // a failing hook must not keep the stop from completing
  }
  stopHosts();
  return { jobs: rows.length, pids };
}

// Kills the desktop and browser host processes, so a long keyboard.type or a hung tree read
// dies now, then has a fresh host lift any key or button the dead one left down.
// Release only follows when a desktop host was up, so a stop never starts one for nothing.
export function stopHosts(): void {
  let wasUp = false;
  try {
    wasUp = currentHost().supported;
  } catch {
    // treat an unreadable host as not up
  }
  for (const host of [currentHost, currentBrowser]) {
    try {
      host().stop();
    } catch {
      // one host that cannot be stopped must not keep the other from being stopped
    }
  }
  if (!wasUp) return;
  try {
    void currentHost()
      .call('release', {})
      .catch(() => {});
  } catch {
    // a host whose call throws synchronously must not fail the stop
  }
}

export function clear(): void {
  haltedReason = null;
}

function tokenFile(): string {
  return path.join(DATA_DIR, 'assistant', 'stop-token');
}

export function ensureStopToken(): string {
  const file = tokenFile();
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
  } catch {
    // not written yet
  }
  const token = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, token);
  return token;
}

export function verifyStopToken(token: string | undefined | null): boolean {
  if (!token) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(ensureStopToken());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
