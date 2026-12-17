import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import type { Host, HostDisplay, HostReply, HostRequest } from './protocol.js';

// One long-lived host process, spoken to over stdin/stdout JSON lines (see protocol.ts).
// Requests are numbered and matched to replies by id, each times out on its own, and
// a host that dies is started again by the next call, at most `restartLimit` times a minute.

export interface HostSpawn {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface HostProcessOptions {
  platform: string;
  spawn: () => HostSpawn; // how to start the host
  timeouts?: Partial<Record<string, number>>; // per-op ms
  restartLimit?: number; // restarts per minute, default 3
  // Kill the whole process tree on stop (the browser host's Chromium children). Off by default:
  // the desktop host works in-process, and its children are the apps the operator opened.
  killTree?: boolean;
  log?: (line: string) => void;
}

// Kills the host and, when `tree`, everything it started (the browser host's Chromium children),
// so no grandchild keeps a profile lock. Windows: taskkill /T; POSIX: the process group
// (the host is spawned detached there, so it leads its own group).
function killHost(child: ChildProcessWithoutNullStreams, tree: boolean): void {
  const pid = child.pid;
  if (pid && tree) {
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
      } else {
        process.kill(-pid, 'SIGKILL');
      }
    } catch {
      // the group may already be gone; the plain kill below covers the leader
    }
  }
  try {
    child.kill();
  } catch {
    // already dead
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_TIMEOUTS: Record<string, number> = { 'screen.shot': 5_000, 'ui.tree': 10_000 };
const READY_TIMEOUT_MS = 20_000;
const RESTART_WINDOW_MS = 60_000;
// This many timed-out calls in a row, with no reply in between, means the host is wedged.
const WEDGED_AFTER_TIMEOUTS = 3;

interface Pending {
  op: string;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class HostProcess implements Host {
  readonly operable = true;
  readonly platform: string;
  private readonly opts: HostProcessOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private starting: Promise<void> | null = null;
  private abortStart: ((err: Error) => void) | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private spawned = 0;
  private restarts: number[] = [];
  private lastDisplays: HostDisplay[] = [];
  private timeoutsInARow = 0;

  constructor(opts: HostProcessOptions) {
    this.platform = opts.platform;
    this.opts = opts;
  }

  // Whether stop() kills the host's whole process tree.
  get killsTree(): boolean {
    return this.opts.killTree === true;
  }

  // True once a ready event was seen and the process is still alive.
  get supported(): boolean {
    return this.ready && this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  displays(): HostDisplay[] {
    return this.lastDisplays;
  }

  // Spawns the host (if it is not already up) and resolves on its ready event.
  start(): Promise<void> {
    if (this.supported) return Promise.resolve();
    if (this.starting) return this.starting;
    // A host that exited but whose stdout has not closed yet: settle its calls before replacing it.
    if (this.child) this.died(`host exited (code ${this.child.exitCode})`);
    if (this.spawned > 0) {
      const now = Date.now();
      this.restarts = this.restarts.filter(t => now - t < RESTART_WINDOW_MS);
      if (this.restarts.length >= (this.opts.restartLimit ?? 3)) {
        return Promise.reject(new Error('host unavailable: restarted too often'));
      }
      this.restarts.push(now);
    }
    this.spawned++;
    this.starting = this.launch().finally(() => {
      this.starting = null;
      this.abortStart = null;
    });
    return this.starting;
  }

  async call(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.supported) await this.start();
    const child = this.child;
    if (!child || !this.supported) throw new Error('host unavailable');
    const id = this.nextId++;
    const ms = this.timeoutFor(op);
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${op} timed out after ${ms}ms`));
        // One slow call leaves the host alone; several in a row get it killed, and the next call starts a fresh one.
        if (this.child === child && ++this.timeoutsInARow >= WEDGED_AFTER_TIMEOUTS) {
          const message = `host restarted: ${this.timeoutsInARow} calls in a row timed out`;
          this.log(message);
          this.discard(message);
        }
      }, ms);
      this.pending.set(id, { op, resolve, reject, timer });
      const request: HostRequest = { id, op, args };
      child.stdin.write(JSON.stringify(request) + '\n');
    });
  }

  // Kills the process and rejects every pending call. A later call starts it again.
  stop(): void {
    this.abortStart?.(new Error('host stopped'));
    this.discard('host stopped');
  }

  private timeoutFor(op: string): number {
    const own = this.opts.timeouts;
    if (own && Object.hasOwn(own, op)) {
      const ms = own[op];
      if (typeof ms === 'number') return ms;
    }
    return Object.hasOwn(DEFAULT_TIMEOUTS, op) ? DEFAULT_TIMEOUTS[op] : DEFAULT_TIMEOUT_MS;
  }

  private discard(message: string): void {
    const child = this.child;
    this.child = null;
    this.ready = false;
    this.rejectAll(message);
    if (child && child.exitCode === null && child.signalCode === null) killHost(child, this.opts.killTree === true);
  }

  private launch(): Promise<void> {
    const how = this.opts.spawn();
    const child = spawn(how.command, how.args, {
      cwd: how.cwd,
      env: how.env ? { ...process.env, ...how.env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: this.opts.killTree === true && process.platform !== 'win32',
    });
    this.child = child;
    this.ready = false;
    this.timeoutsInARow = 0;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const readyTimer = setTimeout(() => {
        settle(new Error(`host did not become ready within ${READY_TIMEOUT_MS}ms`));
        if (this.child === child) this.stop();
      }, READY_TIMEOUT_MS);
      const settle = (err: Error | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        if (err) reject(err);
        else resolve();
      };
      this.abortStart = err => settle(err);

      // A write to a dead host fails with EPIPE; the exit handler reports it to the caller.
      child.stdin.on('error', err => this.log(`host stdin: ${err.message}`));
      readline.createInterface({ input: child.stderr }).on('line', line => this.log(`host stderr: ${line}`));
      const stdout = readline.createInterface({ input: child.stdout });
      stdout.on('line', line => {
        if (this.child !== child) return;
        if (this.onLine(line)) settle(null);
      });

      // 'exit' can arrive before the last stdout lines are read, so a death is handled once
      // stdout has been read to the end too (or a second after the exit, if something still holds it).
      let exited = false;
      let stdoutDone = false;
      let exitCode: number | null = null;
      let graceTimer: NodeJS.Timeout | undefined;
      const onDeath = (): void => {
        clearTimeout(graceTimer);
        if (this.child !== child) return;
        const message = `host exited (code ${exitCode})`;
        this.log(message);
        this.died(message);
        settle(new Error(message));
      };
      stdout.on('close', () => {
        stdoutDone = true;
        if (exited) onDeath();
      });
      child.on('exit', code => {
        exited = true;
        exitCode = code;
        if (stdoutDone) onDeath();
        else graceTimer = setTimeout(onDeath, 1_000);
      });
      child.on('error', err => {
        this.log(`host error: ${err.message}`);
        if (this.child !== child) return;
        const message = `host failed to start: ${err.message}`;
        this.died(message);
        settle(new Error(message));
      });
    });
  }

  // Handles one stdout line; returns true when it was the ready event.
  private onLine(line: string): boolean {
    const text = line.trim();
    if (!text) return false;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      this.log(`host wrote a non-JSON line: ${text.slice(0, 200)}`);
      return false;
    }
    if (!msg || typeof msg !== 'object') {
      this.log(`host wrote a non-object line: ${text.slice(0, 200)}`);
      return false;
    }
    const record = msg as Record<string, unknown>;
    if (record.event === 'ready') {
      this.lastDisplays = Array.isArray(record.displays) ? (record.displays as HostDisplay[]) : [];
      this.ready = true;
      return true;
    }
    if (typeof record.id !== 'number') {
      this.log(`host wrote a line with no id: ${text.slice(0, 200)}`);
      return false;
    }
    const reply = record as unknown as HostReply;
    const pending = this.pending.get(reply.id);
    if (!pending) {
      this.log(`host replied to unknown id ${reply.id}`);
      return false;
    }
    this.pending.delete(reply.id);
    clearTimeout(pending.timer);
    this.timeoutsInARow = 0; // any reply, even an error, shows the host is still answering
    if (reply.ok) pending.resolve(reply.result);
    else pending.reject(new Error(typeof reply.error === 'string' ? reply.error : `${pending.op} failed`));
    return false;
  }

  private died(message: string): void {
    this.child = null;
    this.ready = false;
    this.rejectAll(message);
  }

  private rejectAll(message: string): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new Error(message));
    }
  }

  private log(line: string): void {
    this.opts.log?.(line);
  }
}
