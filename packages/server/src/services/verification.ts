import { HttpError } from '../util.js';

// How a project's product is started so a verification stage can drive it.
//
// A stage that records a flow needs the product running from the task's
// worktree - a web app on a port of its own with data of its own, a mobile app
// installed on an emulator, or a desktop app started with a debugging port the
// flow helper attaches to - so what it drives is the branch under review and
// nothing it does touches the real instance. The project says how.
//
// Web, for Friday itself:
//   start:  npm start
//   ready:  /api/health
//   env:    FRIDAY_PORT={port}  FRIDAY_DATA_DIR={scratch}  FRIDAY_DB_FILE={scratch}/friday.db
//
// Android, for a Flutter app:
//   avd:    Pixel_9_API_34
//   build:  flutter build apk --debug
//   apk:    build/app/outputs/flutter-apk/app-debug.apk
//   appId:  com.example.app
//
// Desktop, for an Electron app:
//   build:  npm run build
//   start:  npm run start:desktop -- --remote-debugging-port={cdpPort}
//
// Other, for a product Friday cannot start for the stage (a CLI, a service
// somebody else hosts, a library): nothing is started, the stage runs anyway
// and works out how to exercise the change itself.

export interface VerificationLogin {
  user: string;
  password: string;
}

export interface WebVerification {
  kind: 'web';
  start: string;
  build: string | null;
  ready: string;
  env: Record<string, string>;
  login: VerificationLogin | null;
  timeoutSec: number;
}

export interface AndroidVerification {
  kind: 'android';
  avd: string;
  build: string | null;
  // The APK to install, relative to the worktree; empty when the app is
  // already on the image.
  apk: string | null;
  appId: string;
  // Wipe the emulator's user data on boot, so every run starts from a fresh
  // device. Slower, and off unless the project asks.
  wipe: boolean;
  login: VerificationLogin | null;
  timeoutSec: number;
}

// A Chromium-based desktop app (Electron and the like): started from the
// worktree with a remote debugging port the flow helper attaches to, since a
// desktop window has no URL to point a fresh browser at. {cdpPort} in the
// start command is that port, and is required - without it nothing can attach.
export interface DesktopVerification {
  kind: 'desktop';
  start: string;
  build: string | null;
  env: Record<string, string>;
  login: VerificationLogin | null;
  timeoutSec: number;
}

// A product Friday has nothing to start for the stage. The stage still runs;
// it works out how to exercise the change itself (calling an API, running the
// CLI, reading logs) and attaches whatever it captured. Distinct from clearing
// the settings, which skips the stage entirely.
export interface OtherVerification {
  kind: 'other';
  build: string | null;
  login: VerificationLogin | null;
  timeoutSec: number;
}

export type VerificationSettings = WebVerification | AndroidVerification | DesktopVerification | OtherVerification;

export const KINDS = ['web', 'android', 'desktop', 'other'] as const;
export const MAX_ENV_ENTRIES = 20;
const MAX_COMMAND_CHARS = 300;
const DEFAULT_TIMEOUT_SEC = 120;
const DEFAULT_ANDROID_TIMEOUT_SEC = 300;
const DEFAULT_DESKTOP_TIMEOUT_SEC = 180;
// The placeholder a desktop start command has to carry: Friday picks the port
// per run, the same way it picks a web app's.
export const CDP_PORT_TOKEN = '{cdpPort}';

const oneLine = (v: unknown, what: string, max = MAX_COMMAND_CHARS): string => {
  const s = (typeof v === 'string' ? v : '').trim();
  if (/[\r\n]/.test(s)) throw new HttpError(400, `${what} must be a single line`);
  if (s.length > max) throw new HttpError(400, `${what} is capped at ${max} characters`);
  return s;
};

const clampTimeout = (raw: unknown, dflt: number): number => {
  const n = Number(raw ?? dflt);
  return Number.isFinite(n) ? Math.max(10, Math.min(900, Math.round(n))) : dflt;
};

function normalizeLogin(raw: unknown): VerificationLogin | null {
  if (raw == null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const user = oneLine(r.user, 'the login user', 200);
  const password = oneLine(r.password, 'the login password', 200);
  return user || password ? { user, password } : null;
}

function parseEnv(raw: unknown): Record<string, string> {
  const env: Record<string, string> = {};
  if (raw == null) return env;
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new HttpError(400, 'env must be an object of variable names to values');
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_ENV_ENTRIES) throw new HttpError(400, `env is capped at ${MAX_ENV_ENTRIES} variables`);
  for (const [k, v] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      throw new HttpError(400, `"${k}" is not a valid environment variable name`);
    env[k] = oneLine(v, `the value of ${k}`, 500);
  }
  return env;
}

// Absent, null, or kind "off" clears the settings. Anything else has to be a
// complete, runnable description or it is refused, so a stage never starts a
// product from half a recipe.
export function normalizeVerification(raw: unknown): VerificationSettings | null {
  if (raw == null || raw === false || raw === '') return null;
  if (typeof raw !== 'object') throw new HttpError(400, 'verification settings must be an object');
  const r = raw as Record<string, unknown>;
  if (r.kind == null || r.kind === 'off' || r.kind === '') return null;
  if (typeof r.kind !== 'string' || !(KINDS as readonly string[]).includes(r.kind))
    throw new HttpError(400, `verification kind must be one of: ${KINDS.join(', ')}`);

  if (r.kind === 'android') {
    const avd = oneLine(r.avd, 'the emulator (AVD) name', 100);
    if (!avd) throw new HttpError(400, 'an emulator (AVD) name is required to verify on a device');
    const appId = oneLine(r.appId, 'the app id', 200);
    if (!/^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/.test(appId))
      throw new HttpError(400, 'the app id must be a package name like com.example.app');
    const apk = oneLine(r.apk, 'the APK path', 300) || null;
    if (apk && (apk.startsWith('/') || /^[A-Za-z]:/.test(apk) || apk.split(/[\\/]/).includes('..')))
      throw new HttpError(400, 'the APK path must be inside the worktree');
    return {
      kind: 'android',
      avd,
      build: oneLine(r.build, 'the build command') || null,
      apk,
      appId,
      wipe: r.wipe === true || r.wipe === 'true',
      login: normalizeLogin(r.login),
      timeoutSec: clampTimeout(r.timeoutSec, DEFAULT_ANDROID_TIMEOUT_SEC),
    };
  }

  if (r.kind === 'desktop') {
    const start = oneLine(r.start, 'the start command');
    if (!start) throw new HttpError(400, 'a start command is required to start the desktop app');
    if (!start.includes(CDP_PORT_TOKEN))
      throw new HttpError(
        400,
        `the start command must pass ${CDP_PORT_TOKEN} to the app (for example "npm run desktop -- --remote-debugging-port=${CDP_PORT_TOKEN}"), so the stage can attach to it`,
      );
    return {
      kind: 'desktop',
      start,
      build: oneLine(r.build, 'the build command') || null,
      env: parseEnv(r.env),
      login: normalizeLogin(r.login),
      timeoutSec: clampTimeout(r.timeoutSec, DEFAULT_DESKTOP_TIMEOUT_SEC),
    };
  }

  if (r.kind === 'other') {
    return {
      kind: 'other',
      build: oneLine(r.build, 'the build command') || null,
      login: normalizeLogin(r.login),
      timeoutSec: clampTimeout(r.timeoutSec, DEFAULT_TIMEOUT_SEC),
    };
  }

  const start = oneLine(r.start, 'the start command');
  if (!start) throw new HttpError(400, 'a start command is required to start the web app');
  const build = oneLine(r.build, 'the build command') || null;
  const ready = oneLine(r.ready, 'the ready path', 200) || '/';
  if (!ready.startsWith('/')) throw new HttpError(400, 'the ready path must start with "/"');

  return {
    kind: 'web',
    start,
    build,
    ready,
    env: parseEnv(r.env),
    login: normalizeLogin(r.login),
    timeoutSec: clampTimeout(r.timeoutSec, DEFAULT_TIMEOUT_SEC),
  };
}

// Fills {port}, {scratch} and {cdpPort} in one value: an env value, or a
// desktop app's start command.
export function expandVars(value: string, vars: { port: number; scratch: string }): string {
  return value
    .replace(/\{port\}/g, String(vars.port))
    .replace(/\{cdpPort\}/g, String(vars.port))
    .replace(/\{scratch\}/g, vars.scratch);
}

// The same over every env value.
export function expandEnv(
  env: Record<string, string>,
  vars: { port: number; scratch: string },
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) out[k] = expandVars(v, vars);
  return out;
}
