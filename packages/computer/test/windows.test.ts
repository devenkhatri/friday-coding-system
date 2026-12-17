import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HostProcess } from '../src/host.js';
import type { Screenshot, UiTree, WindowInfo } from '../src/protocol.js';
import { spawnWindowsHost } from '../src/windows/index.js';

// The real Windows host. Skipped unless asked for, because it reads the screen and the
// clipboard of the machine it runs on: FRIDAY_COMPUTER_TESTS=1 npm test -w @friday/computer.
// It never clicks or types.

describe.skipIf(process.platform !== 'win32' || process.env.FRIDAY_COMPUTER_TESTS !== '1')('Windows host', () => {
  let host: HostProcess;
  let scriptDir: string;
  const log: string[] = [];

  beforeAll(async () => {
    scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-computer-host-'));
    host = spawnWindowsHost({ scriptDir, log: line => log.push(line) });
    const started = Date.now();
    try {
      await host.start();
    } catch (err) {
      throw new Error(`${(err as Error).message}\n${log.join('\n')}`);
    }
    console.log(`host ready in ${Date.now() - started}ms`);
  }, 25_000);

  afterAll(() => {
    host?.stop();
    if (scriptDir) fs.rmSync(scriptDir, { recursive: true, force: true });
  });

  it('reports at least one display', () => {
    expect(host.supported).toBe(true);
    const displays = host.displays();
    expect(displays.length).toBeGreaterThanOrEqual(1);
    expect(displays.filter(d => d.primary)).toHaveLength(1);
    console.log('displays', JSON.stringify(displays));
  });

  it('answers ping', async () => {
    const reply = (await host.call('ping')) as { ok: boolean; uptimeMs: number; dpi: string };
    console.log('ping', JSON.stringify(reply));
    expect(reply.ok).toBe(true);
    expect(reply.uptimeMs).toBeGreaterThan(0);
    expect(['per-monitor-v2', 'system']).toContain(reply.dpi);
  });

  it('takes a JPEG screenshot no larger than 1568 on its long edge', async () => {
    const started = Date.now();
    const shot = (await host.call('screen.shot')) as Screenshot;
    console.log(
      `screen.shot ${shot.width}x${shot.height} scale ${shot.scale} display ${JSON.stringify(shot.display)} ` +
        `${Math.round(shot.data.length / 1024)}KB base64 in ${Date.now() - started}ms`,
    );
    expect(shot.mediaType).toBe('image/jpeg');
    expect(shot.data.startsWith('/9j/')).toBe(true);
    expect(Math.max(shot.width, shot.height)).toBeLessThanOrEqual(1568);
    expect(shot.scale).toBeGreaterThan(0);
    expect(shot.scale).toBeLessThanOrEqual(1);
    expect(Math.abs(shot.display.width * shot.scale - shot.width)).toBeLessThanOrEqual(1);
  });

  it('lists the visible windows', async () => {
    const { windows } = (await host.call('window.list')) as { windows: WindowInfo[] };
    console.log(
      `window.list ${windows.length} windows, foreground: ${JSON.stringify(windows.find(w => w.foreground))}`,
    );
    expect(windows.length).toBeGreaterThanOrEqual(1);
    for (const w of windows) {
      expect(typeof w.handle).toBe('number');
      expect(w.title.length).toBeGreaterThan(0);
    }
  });

  it('reads the foreground window as a UI Automation tree', async () => {
    const started = Date.now();
    const tree = (await host.call('ui.tree', { window: 'foreground' })) as UiTree;
    console.log(
      `ui.tree "${tree.window.title}" (${tree.window.process}): ${tree.nodes.length} nodes, truncated ${tree.truncated}, ` +
        `${Date.now() - started}ms; first ${JSON.stringify(tree.nodes.slice(0, 3))}`,
    );
    expect(tree.nodes.length).toBeGreaterThanOrEqual(1);
    expect(tree.nodes[0].depth).toBe(0);
    for (const node of tree.nodes) expect(node.role.length).toBeGreaterThan(0);
  });

  it('round-trips the clipboard, non-ASCII included', async () => {
    const previous = (await host.call('clipboard.get')) as { text: string };
    const text = `Friday test ${Date.now()} - café ✓ 日本`;
    try {
      await expect(host.call('clipboard.set', { text })).resolves.toEqual({ ok: true });
      await expect(host.call('clipboard.get')).resolves.toEqual({ text });
    } finally {
      await host.call('clipboard.set', { text: previous.text });
    }
  });

  it('reports an app that does not exist, after the Start menu and Store app lookups find nothing', async () => {
    await expect(host.call('app.open', { name: 'Friday No Such App 7c1e' })).rejects.toThrow(
      'No Start menu entry or installed app matches it either',
    );
  });

  it('releases held keys and buttons', async () => {
    await expect(host.call('release')).resolves.toEqual({ ok: true });
  });

  it('rejects an unknown key', async () => {
    await expect(host.call('keyboard.press', { keys: 'nosuchkey' })).rejects.toThrow("unknown key 'nosuchkey'");
  });

  it('rejects an unknown op', async () => {
    await expect(host.call('no.such.op')).rejects.toThrow('unknown op no.such.op');
  });
});
