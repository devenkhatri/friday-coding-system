import { describe, expect, it } from 'vitest';
import { browserHostSpawn, spawnBrowserHost } from './browser.js';

const opts = {
  scriptPath: '/x/browser-host.mjs',
  profileDir: '/data/browser-profile',
  downloadsDir: '/data/downloads',
};

describe('browser host spawn', () => {
  it('runs the script under this node with the profile and downloads in the env', () => {
    const spawn = browserHostSpawn(opts);
    expect(spawn.command).toBe(process.execPath);
    expect(spawn.args).toEqual(['/x/browser-host.mjs']);
    expect(spawn.env).toEqual({ FRIDAY_BROWSER_PROFILE: '/data/browser-profile', FRIDAY_DOWNLOADS: '/data/downloads' });
  });

  it('passes headless and the channel only when given', () => {
    const spawn = browserHostSpawn({ ...opts, headless: true, channel: 'msedge' });
    expect(spawn.env).toMatchObject({ FRIDAY_BROWSER_HEADLESS: '1', FRIDAY_BROWSER_CHANNEL: 'msedge' });
  });

  it('builds a browser host without starting it', () => {
    const host = spawnBrowserHost(opts);
    expect(host.platform).toBe('browser');
    expect(host.operable).toBe(true);
    expect(host.supported).toBe(false);
    expect(host.killsTree).toBe(true);
    host.stop();
  });
});
