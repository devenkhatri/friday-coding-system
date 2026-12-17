import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../env.js';
import {
  AppStartError,
  BUILD_TIMEOUT_MS,
  SHELL_SPAWN,
  killShellTree,
  pickPort,
  runToExit,
  tail,
  type RunningApp,
  type StartOptions,
} from './appUnderTest.js';
import { expandEnv, expandVars, type DesktopVerification } from './verification.js';
import { errorMessage } from '../util.js';

// The product under test when the product is a desktop app: a Chromium-based
// app (Electron and the like) started from the task's worktree with a remote
// debugging port of Friday's choosing, so the flow helper can attach to the
// window it opens (packages/e2e/src/index.mjs). A desktop window has no URL to
// point a fresh browser at, which is why the recipe has to hand the port to
// the app - {cdpPort} in its start command - rather than Friday guessing one.
//
// Ready here means the debugging endpoint answers: /json/version is what
// Chromium serves once the app is up and attachable, the desktop equivalent of
// a web app's ready path.

const READY_PATH = '/json/version';

export interface RunningDesktopApp extends RunningApp {
  kind: 'desktop';
  cdpUrl: string;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function attachable(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    return r.ok;
  } catch {
    return false;
  }
}

// Builds (when the recipe says so), starts the app with the debugging port
// filled in, and waits until that port answers. Throws AppStartError with the
// app's output when any of that fails, leaving nothing running behind.
export async function start(settings: DesktopVerification, opts: StartOptions): Promise<RunningDesktopApp> {
  const port = await pickPort(opts.port);
  fs.mkdirSync(path.join(DATA_DIR, 'apps'), { recursive: true });
  const scratch = fs.mkdtempSync(path.join(DATA_DIR, 'apps', `${opts.label.replace(/[^\w.-]+/g, '-')}-`));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...expandEnv(settings.env, { port, scratch }),
    FRIDAY_APP_SCRATCH: scratch,
    FORCE_COLOR: '0',
    CI: '1',
  };
  // Friday's own desktop shell sets this when it runs Electron as a plain Node
  // process; inherited here it would stop the app under test ever opening a
  // window, and the stage would wait out its whole timeout for a port nothing
  // is listening on.
  delete env.ELECTRON_RUN_AS_NODE;

  const cleanScratch = () => {
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  };

  if (settings.build) {
    opts.onNote?.(`Building the app: ${settings.build}`);
    const b = await runToExit(settings.build, opts.worktree, env, BUILD_TIMEOUT_MS);
    if (b.code !== 0) {
      cleanScratch();
      throw new AppStartError(`the build command failed (exit ${b.code ?? 'none'}): ${settings.build}`, b.output);
    }
  }

  const command = expandVars(settings.start, { port, scratch });
  const cdpUrl = `http://127.0.0.1:${port}`;
  const out = tail();
  let exited: number | null | undefined;
  let child: ChildProcess;
  try {
    child = spawn(command, { cwd: opts.worktree, env, ...SHELL_SPAWN });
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
  while (Date.now() < deadline) {
    if (exited !== undefined) {
      cleanScratch();
      throw new AppStartError(
        `the app exited (code ${exited ?? 'none'}) before its debugging port answered: ${command}`,
        out.read(),
      );
    }
    if (await attachable(cdpUrl + READY_PATH)) {
      return {
        kind: 'desktop',
        cdpUrl,
        url: cdpUrl,
        port,
        scratch,
        pid: child.pid ?? null,
        env: {
          FRIDAY_APP_KIND: 'desktop',
          FRIDAY_CDP_URL: cdpUrl,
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
    `the app did not open its debugging port within ${settings.timeoutSec}s: ${command}`,
    out.read(),
  );
}
