import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { killTree } from './claude.js';
import { runToExit, AppStartError, type RunningApp } from './appUnderTest.js';
import type { AndroidVerification } from './verification.js';
import { errorMessage } from '../util.js';

// The product under test when the product is a mobile app: an Android
// emulator booted headless for the stage, the branch's build installed on
// it, and the emulator killed when the stage ends. The flow helper drives it
// through adb (packages/e2e/src/android.mjs); this only gets it there.
//
// Tests point FRIDAY_ADB and FRIDAY_EMULATOR at scripts; a .mjs is run with
// node, anything else is executed as is.

const IS_WIN = process.platform === 'win32';
const BUILD_TIMEOUT_MS = 20 * 60 * 1000;
const OUTPUT_TAIL = 8_000;

const sdk = () => process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? null;
export const adbBin = () =>
  process.env.FRIDAY_ADB ?? (sdk() ? path.join(sdk()!, 'platform-tools', IS_WIN ? 'adb.exe' : 'adb') : 'adb');
export const emulatorBin = () =>
  process.env.FRIDAY_EMULATOR ??
  (sdk() ? path.join(sdk()!, 'emulator', IS_WIN ? 'emulator.exe' : 'emulator') : 'emulator');

function command(bin: string, args: string[]): [string, string[]] {
  return /\.m?js$/.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
}

export function run(
  bin: string,
  args: string[],
  timeoutMs = 60_000,
): Promise<{ code: number | string | null; stdout: string; stderr: string }> {
  const [b, a] = command(bin, args);
  return new Promise(resolve => {
    execFile(
      b,
      a,
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: timeoutMs },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (err.code ?? 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      },
    );
  });
}

const adb = (serial: string, args: string[], timeoutMs?: number) => run(adbBin(), ['-s', serial, ...args], timeoutMs);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// The emulator's console port has to be even and free; its serial is derived
// from it, which is what lets two emulators run side by side.
async function freeConsolePort(): Promise<number> {
  for (let port = 5554; port <= 5680; port += 2) {
    const ok = await new Promise<boolean>(resolve => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
    });
    if (ok) return port;
  }
  throw new AppStartError('no free emulator console port between 5554 and 5680', '');
}

export async function listAvds(): Promise<string[]> {
  const r = await run(emulatorBin(), ['-list-avds'], 30_000);
  return r.code === 0
    ? r.stdout
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(l => l && !l.startsWith('INFO'))
    : [];
}

export interface RunningDevice extends RunningApp {
  kind: 'android';
  serial: string;
  appId: string;
}

// Boots the emulator, waits for Android to finish booting, builds and
// installs the app when the recipe says so. Throws AppStartError with the
// output so far when any of that fails, leaving no emulator behind.
export async function start(
  settings: AndroidVerification,
  opts: { worktree: string; label: string; baseBranch?: string; onNote?: (text: string) => void },
): Promise<RunningDevice> {
  const avds = await listAvds();
  if (avds.length && !avds.includes(settings.avd)) {
    throw new AppStartError(`no emulator named "${settings.avd}"; this machine has: ${avds.join(', ')}`, '');
  }

  let output = '';
  const keep = (chunk: Buffer | string) => {
    output = (output + chunk.toString()).slice(-OUTPUT_TAIL * 2);
  };

  if (settings.build) {
    opts.onNote?.(`Building the app: ${settings.build}`);
    const b = await runToExit(
      settings.build,
      opts.worktree,
      { ...process.env, FORCE_COLOR: '0', CI: '1' },
      BUILD_TIMEOUT_MS,
    );
    if (b.code !== 0)
      throw new AppStartError(`the build command failed (exit ${b.code ?? 'none'}): ${settings.build}`, b.output);
  }
  if (settings.apk) {
    const apkAbs = path.resolve(opts.worktree, settings.apk);
    if (!fs.existsSync(apkAbs))
      throw new AppStartError(`the APK is not there after the build: ${settings.apk}`, output);
  }

  const port = await freeConsolePort();
  const serial = `emulator-${port}`;
  const args = [
    '-avd',
    settings.avd,
    '-port',
    String(port),
    '-no-window',
    '-no-audio',
    '-no-boot-anim',
    '-no-snapshot-save',
    ...(settings.wipe ? ['-wipe-data'] : []),
  ];
  opts.onNote?.(`Booting the emulator ${settings.avd} as ${serial}${settings.wipe ? ' with a wiped device' : ''}`);
  const [bin, all] = command(emulatorBin(), args);
  let exited: number | null | undefined;
  let child: ChildProcess;
  try {
    child = spawn(bin, all, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    throw new AppStartError(`the emulator could not start: ${errorMessage(err)}`, output);
  }
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  child.on('error', err => {
    keep(String(err.message));
    exited = null;
  });
  child.on('close', code => {
    exited = code;
  });

  const stop = async () => {
    await adb(serial, ['emu', 'kill'], 15_000).catch(() => {});
    for (let i = 0; i < 40 && exited === undefined; i++) await sleep(250);
    if (exited === undefined && child.pid) killTree(child.pid);
  };

  const deadline = Date.now() + settings.timeoutSec * 1000;
  let booted = false;
  while (Date.now() < deadline) {
    if (exited !== undefined)
      throw new AppStartError(
        `the emulator exited (code ${exited ?? 'none'}) before Android finished booting`,
        output.slice(-OUTPUT_TAIL),
      );
    const r = await adb(serial, ['shell', 'getprop', 'sys.boot_completed'], 10_000);
    if (r.code === 0 && r.stdout.trim() === '1') {
      booted = true;
      break;
    }
    await sleep(2_000);
  }
  if (!booted) {
    await stop();
    throw new AppStartError(
      `the emulator did not finish booting within ${settings.timeoutSec}s`,
      output.slice(-OUTPUT_TAIL),
    );
  }

  if (settings.apk) {
    opts.onNote?.(`Installing ${settings.apk} on ${serial}`);
    const r = await adb(serial, ['install', '-r', '-t', path.resolve(opts.worktree, settings.apk)], 5 * 60 * 1000);
    if (r.code !== 0 || /Failure/.test(r.stdout)) {
      await stop();
      throw new AppStartError(
        `installing the APK failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`,
        output.slice(-OUTPUT_TAIL),
      );
    }
  }

  return {
    kind: 'android',
    serial,
    appId: settings.appId,
    url: `android://${serial}/${settings.appId}`,
    port,
    scratch: '',
    pid: child.pid ?? null,
    env: {
      FRIDAY_APP_KIND: 'android',
      FRIDAY_DEVICE_SERIAL: serial,
      FRIDAY_APP_ID: settings.appId,
      ...(opts.baseBranch ? { FRIDAY_BASE_BRANCH: opts.baseBranch } : {}),
    },
    output: () => output.slice(-OUTPUT_TAIL),
    stop,
  };
}
