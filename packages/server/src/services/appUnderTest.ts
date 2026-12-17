import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DATA_DIR } from '../env.js';
import { killTree } from './claude.js';
import { expandEnv, type OtherVerification, type VerificationSettings, type WebVerification } from './verification.js';
import { errorMessage } from '../util.js';

// The product under test: this project's product, started from a task's
// worktree so a verification stage drives the branch under review.
//
// What "started" means depends on the project's kind: a web app on a port
// (here), a mobile app on an emulator (androidDevice.ts), a desktop app with a
// debugging port to attach to (desktopApp.ts), or nothing at all when the
// project says there is nothing Friday can start - the stage still runs and
// exercises the change its own way.
//
// Isolation is a fresh instance, not a fresh desktop: a port Friday picks, a
// scratch directory Friday makes for whatever data the product keeps, and the
// project's own recipe (services/verification.ts) for how to build, start and
// recognise it as ready. Stopping it kills the whole process tree - "npm
// start" is a parent of the real server - and removes the scratch directory.

export class AppStartError extends Error {
  constructor(
    message: string,
    public readonly output: string,
  ) {
    super(message);
    this.name = 'AppStartError';
  }
}

export interface RunningApp {
  kind: 'web' | 'android' | 'desktop' | 'other';
  url: string;
  port: number;
  scratch: string;
  pid: number | null;
  // What the stage's agent and check command are told about the product:
  // FRIDAY_APP_KIND, and where it is (FRIDAY_APP_URL, or the device and app).
  env: Record<string, string>;
  // The product's output so far, tail only, for evidence and diagnosis.
  output(): string;
  stop(): Promise<void>;
}

const OUTPUT_TAIL = 8_000;
export const BUILD_TIMEOUT_MS = 15 * 60 * 1000;

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

// A tail buffer that never grows past OUTPUT_TAIL. Shared with the desktop
// launcher (desktopApp.ts), which keeps its app's output the same way.
export function tail() {
  let text = '';
  return {
    push: (chunk: Buffer | string) => {
      text = (text + chunk.toString()).slice(-OUTPUT_TAIL * 2);
    },
    read: () => text.slice(-OUTPUT_TAIL),
  };
}

// One shell line run to completion with its output tail kept. Shared with
// re-verify, which runs the flows the same way a stage's check does.
export function runToExit(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ code: number | null; output: string }> {
  return new Promise(resolve => {
    const out = tail();
    let settled = false;
    const finish = (code: number | null) => {
      if (!settled) {
        settled = true;
        resolve({ code, output: out.read() });
      }
    };
    let child: ChildProcess;
    try {
      child = spawn(command, { cwd, env, ...SHELL_SPAWN });
    } catch (err) {
      out.push(errorMessage(err));
      finish(null);
      return;
    }
    child.stdout?.on('data', out.push);
    child.stderr?.on('data', out.push);
    const timer = setTimeout(() => {
      out.push(`\n(timed out after ${Math.round(timeoutMs / 60_000)} min)`);
      killShellTree(child.pid);
    }, timeoutMs);
    child.on('error', err => {
      clearTimeout(timer);
      out.push(String(err.message));
      finish(null);
    });
    child.on('close', code => {
      clearTimeout(timer);
      finish(code);
    });
  });
}

async function ready(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2_000), redirect: 'manual' });
    return r.status >= 200 && r.status < 400;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// A shell line spawned as its own process group on POSIX, so stopping it
// reaches what the shell started and not just the shell. Windows has
// taskkill /T for the same job.
export const SHELL_SPAWN = {
  shell: true,
  windowsHide: true,
  detached: process.platform !== 'win32',
  stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
};
export function killShellTree(pid: number | null | undefined): void {
  if (!pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      /* the group is already gone */
    }
  }
  killTree(pid);
}

// Starts whatever the recipe describes: a web app on a port of its own, or a
// mobile app on an emulator (services/androidDevice.ts). Either way the stage
// gets back the same handle.
export interface StartOptions {
  worktree: string;
  label: string;
  onNote?: (text: string) => void;
  port?: number;
  // The run's base branch, so a verify stage's `friday-e2e run --changed` can
  // diff against it (FRIDAY_BASE_BRANCH) instead of only ever seeing every
  // flow in the repository.
  baseBranch?: string;
}

export async function start(settings: VerificationSettings, opts: StartOptions): Promise<RunningApp> {
  if (settings.kind === 'android') {
    const android = await import('./androidDevice.js');
    return android.start(settings, opts);
  }
  if (settings.kind === 'desktop') {
    const desktop = await import('./desktopApp.js');
    return desktop.start(settings, opts);
  }
  if (settings.kind === 'other') return startNothing(settings, opts);
  return startWeb(settings, opts);
}

// "Other": there is nothing for Friday to start, so the stage gets a handle
// that reports exactly that. The recipe's build command still runs when it has
// one, since the stage may well need the branch built before it can exercise
// it any other way.
async function startNothing(settings: OtherVerification, opts: StartOptions): Promise<RunningApp> {
  const out = tail();
  if (settings.build) {
    opts.onNote?.(`Building the product: ${settings.build}`);
    const b = await runToExit(
      settings.build,
      opts.worktree,
      { ...process.env, FORCE_COLOR: '0', CI: '1' },
      BUILD_TIMEOUT_MS,
    );
    out.push(b.output);
    if (b.code !== 0)
      throw new AppStartError(`the build command failed (exit ${b.code ?? 'none'}): ${settings.build}`, b.output);
  }
  return {
    kind: 'other',
    url: '',
    port: 0,
    scratch: '',
    pid: null,
    env: {
      FRIDAY_APP_KIND: 'other',
      ...(opts.baseBranch ? { FRIDAY_BASE_BRANCH: opts.baseBranch } : {}),
    },
    output: out.read,
    stop: async () => {},
  };
}

// Builds (if the recipe says so), starts, and waits until the ready path
// answers. Throws AppStartError with the product's output when any of that
// fails, leaving nothing running behind.
// Whether a port is free to listen on right now.
function portFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

// A restart keeps the address the agent was already given when it can.
export async function pickPort(preferred?: number): Promise<number> {
  return preferred && (await portFree(preferred)) ? preferred : freePort();
}

async function startWeb(settings: WebVerification, opts: StartOptions): Promise<RunningApp> {
  const port = await pickPort(opts.port);
  fs.mkdirSync(path.join(DATA_DIR, 'apps'), { recursive: true });
  const scratch = fs.mkdtempSync(path.join(DATA_DIR, 'apps', `${opts.label.replace(/[^\w.-]+/g, '-')}-`));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...expandEnv(settings.env, { port, scratch }),
    FRIDAY_APP_PORT: String(port),
    FRIDAY_APP_SCRATCH: scratch,
    FORCE_COLOR: '0',
    CI: '1',
  };
  const cleanScratch = () => {
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  };

  if (settings.build) {
    opts.onNote?.(`Building the product: ${settings.build}`);
    const b = await runToExit(settings.build, opts.worktree, env, BUILD_TIMEOUT_MS);
    if (b.code !== 0) {
      cleanScratch();
      throw new AppStartError(`the build command failed (exit ${b.code ?? 'none'}): ${settings.build}`, b.output);
    }
  }

  const url = `http://127.0.0.1:${port}`;
  const out = tail();
  let exited: number | null | undefined;
  let child: ChildProcess;
  try {
    child = spawn(settings.start, { cwd: opts.worktree, env, ...SHELL_SPAWN });
  } catch (err) {
    cleanScratch();
    throw new AppStartError(`the start command could not run: ${errorMessage(err)}`, '');
  }
  child.stdout?.on('data', out.push);
  child.stderr?.on('data', out.push);
  child.on('error', err => {
    out.push(String(err.message));
    exited = null;
  });
  child.on('close', code => {
    exited = code;
  });

  const stop = async () => {
    killShellTree(child.pid);
    for (let i = 0; i < 20 && exited === undefined; i++) await sleep(250);
    cleanScratch();
  };

  const deadline = Date.now() + settings.timeoutSec * 1000;
  const readyUrl = url + settings.ready;
  while (Date.now() < deadline) {
    if (exited !== undefined) {
      cleanScratch();
      throw new AppStartError(
        `the product exited (code ${exited ?? 'none'}) before ${settings.ready} answered: ${settings.start}`,
        out.read(),
      );
    }
    if (await ready(readyUrl)) {
      return {
        kind: 'web',
        url,
        port,
        scratch,
        pid: child.pid ?? null,
        env: {
          FRIDAY_APP_KIND: 'web',
          FRIDAY_APP_URL: url,
          ...(opts.baseBranch ? { FRIDAY_BASE_BRANCH: opts.baseBranch } : {}),
        },
        output: out.read,
        stop,
      };
    }
    await sleep(1_000);
  }
  await stop();
  throw new AppStartError(
    `the product did not answer ${settings.ready} within ${settings.timeoutSec}s: ${settings.start}`,
    out.read(),
  );
}
