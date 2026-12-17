import type { Host, HostDisplay } from './protocol.js';
import { spawnWindowsHost } from './windows/index.js';

export * from './protocol.js';
export { HostProcess } from './host.js';
export type { HostProcessOptions, HostSpawn } from './host.js';
export { spawnWindowsHost, windowsHostSpawn, WINDOWS_HOST_SCRIPT } from './windows/index.js';
export { spawnBrowserHost, browserHostSpawn } from './browser.js';
export type { BrowserHostOptions } from './browser.js';

// A machine this package has no host for: every call fails with the reason.
export class UnsupportedHost implements Host {
  readonly platform: string;
  readonly supported = false;
  readonly operable = false;

  constructor(platform: string) {
    this.platform = platform;
  }

  call(): Promise<unknown> {
    return Promise.reject(new Error('unsupported: this machine cannot be operated'));
  }

  displays(): HostDisplay[] {
    return [];
  }

  stop(): void {}
}

export function hostForPlatform(
  opts: { scriptDir: string; log?: (line: string) => void },
  platform: string = process.platform,
): Host {
  if (platform === 'win32') return spawnWindowsHost(opts);
  return new UnsupportedHost(platform);
}
