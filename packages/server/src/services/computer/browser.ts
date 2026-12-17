import { NullHost, type Host } from './host.js';

// The browser the assistant drives, a second host beside the desktop one (see
// packages/e2e/src/browser-host.mjs). A stub until a real one is set, so the
// browser tools are testable with no browser at all. Whether Friday can operate
// at all stays the desktop host's call (canOperate in host.ts).

let browser: Host = new NullHost();

export function currentBrowser(): Host {
  return browser;
}

export function setBrowser(next: Host): void {
  browser = next;
}
