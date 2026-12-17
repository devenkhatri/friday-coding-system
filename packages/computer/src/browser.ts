import { HostProcess, type HostSpawn } from './host.js';

// The browser as a second host on the same protocol (see packages/e2e/src/browser-host.mjs,
// the script this runs). Driven by roles and names, so it is never an operator-wide
// coordinate space; the desktop host stays the one that decides whether Friday can operate.

export interface BrowserHostOptions {
  scriptPath: string;
  profileDir: string;
  downloadsDir: string;
  headless?: boolean;
  channel?: string;
  log?: (line: string) => void;
}

// Per-op timeouts: the host's own default is 15 s, a page's ops get 20 s, and the two slow ones more.
const TIMEOUTS: Record<string, number> = Object.fromEntries(
  [
    'ping',
    'browser.read',
    'browser.text',
    'browser.find',
    'browser.click',
    'browser.type',
    'browser.press',
    'browser.focused',
    'browser.scroll',
    'browser.back',
    'browser.tabs',
    'browser.tab',
    'browser.shot',
    'release',
  ].map(op => [op, 20_000]),
);
TIMEOUTS['browser.open'] = 45_000;
TIMEOUTS['browser.download'] = 60_000;

export function browserHostSpawn(opts: BrowserHostOptions): HostSpawn {
  const env: Record<string, string> = {
    FRIDAY_BROWSER_PROFILE: opts.profileDir,
    FRIDAY_DOWNLOADS: opts.downloadsDir,
  };
  if (opts.headless) env.FRIDAY_BROWSER_HEADLESS = '1';
  if (opts.channel !== undefined) env.FRIDAY_BROWSER_CHANNEL = opts.channel;
  return { command: process.execPath, args: [opts.scriptPath], env };
}

export function spawnBrowserHost(opts: BrowserHostOptions): HostProcess {
  return new HostProcess({
    platform: 'browser',
    spawn: () => browserHostSpawn(opts),
    timeouts: TIMEOUTS,
    killTree: true,
    log: opts.log,
  });
}
