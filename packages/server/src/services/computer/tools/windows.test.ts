import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from '../../../db.js';
import { makeProject, makeUser } from '../../../test/fixtures.js';
import type { FakeHost } from '../../../test/fakeHost.js';
import { call, install, job } from '../../../test/computerTools.js';

vi.mock('../../claude.js', () => ({
  runClaude: vi.fn(),
  killTree: vi.fn(),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));

const { get } = await import('../registry.js');
const { decide } = await import('../policy.js');
const stop = await import('../stop.js');
const { appOpenRisk } = await import('./windows.js');

let projectFolder: string;
beforeAll(() => {
  projectFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-appopen-'));
  makeProject({ dir: projectFolder });
});
afterAll(() => fs.rmSync(projectFolder, { recursive: true, force: true }));

let host: FakeHost;
beforeEach(() => {
  host = install();
});

describe('window tools', () => {
  it('lists windows in view space and marks the foreground one', async () => {
    host.answers['window.list'] = {
      windows: [
        { handle: 7, title: 'Mail', process: 'mail', x: 0, y: 0, w: 2560, h: 1440, foreground: true },
        { handle: 8, title: 'Notes', process: 'notes', x: 100, y: 100, w: 1000, h: 500, foreground: false },
      ],
    };
    const lines = (await call('window.list')).text.split('\n');
    expect(lines[0]).toBe('handle 7: "Mail" (mail) [0,0 1568x882] foreground');
    expect(lines[1]).toBe('handle 8: "Notes" (notes) [61,61 613x306]');
  });

  it('focuses a window by handle', async () => {
    expect((await call('window.focus', { handle: 8 })).text).toBe('Focused window 8.');
    expect(host.calls.at(-1)).toEqual({ op: 'window.focus', args: { handle: 8 } });
  });

  it('opens an app with args', async () => {
    host.answers['app.open'] = { ok: true, pid: 99 };
    expect((await call('app.open', { name: 'notepad', args: ['a.txt'] })).text).toBe('Opened notepad (pid 99).');
    expect(host.calls.at(-1)).toEqual({ op: 'app.open', args: { name: 'notepad', args: ['a.txt'] } });
    host.answers['app.open'] = { ok: true };
    expect((await call('app.open', { name: 'calc' })).text).toBe('Opened calc.');
  });
});

describe('app.open risk', () => {
  it('is high with arguments, low without', () => {
    expect(appOpenRisk({ name: 'notepad', args: ['a.txt'] })).toBe('high');
    expect(appOpenRisk({ name: 'notepad', args: [] })).toBe('low');
    expect(appOpenRisk({ name: 'notepad' })).toBe('low');
    expect(appOpenRisk({ name: 'calc.exe' })).toBe('low');
  });

  it('is high for a shell or interpreter, with or without an extension, in any case', () => {
    for (const name of [
      'powershell',
      'PowerShell.exe',
      'cmd.exe',
      'pwsh',
      'wscript',
      'bash',
      'node',
      'python3',
      'curl.exe',
    ]) {
      expect(appOpenRisk({ name }), name).toBe('high');
    }
    expect(appOpenRisk({ name: 'C:\\Windows\\System32\\cmd.exe' })).toBe('high');
  });

  it('is high for a script or installer extension', () => {
    for (const name of [
      'run.bat',
      'x.CMD',
      'a.ps1',
      'a.vbs',
      'a.js',
      'a.msi',
      'a.scr',
      'a.reg',
      'a.hta',
      'a.lnk',
      'a.py',
      'a.ps1.',
    ]) {
      expect(appOpenRisk({ name }), name).toBe('high');
    }
    expect(appOpenRisk({ name: 'report.docx' })).toBe('low');
  });

  it('is high for a program in a user-writable folder', () => {
    expect(appOpenRisk({ name: path.join(os.homedir(), 'Downloads', 'setup') })).toBe('high');
    expect(appOpenRisk({ name: path.join(os.tmpdir(), 'thing.exe') })).toBe('high');
    expect(appOpenRisk({ name: path.join(projectFolder, 'tool.exe') })).toBe('high');
  });

  it('is low for a path outside every writable folder', () => {
    const outside = path.join(path.parse(os.homedir()).root, 'Windows', 'notepad.exe');
    expect(appOpenRisk({ name: outside })).toBe('low');
  });

  it('catches Start Menu display names and a drive-relative name', () => {
    for (const name of ['Windows PowerShell', 'Command Prompt', 'Windows Terminal', 'Git Bash', 'C:cmd.exe']) {
      expect(appOpenRisk({ name }), name).toBe('high');
    }
    expect(appOpenRisk({ name: 'Calculator' })).toBe('low');
  });

  it('catches more shells, quoted names, shell: launchers and UNC or device aliases', () => {
    for (const name of [
      'wt',
      'wt.exe',
      'WindowsTerminal.exe',
      'conhost',
      'powershell_ise',
      'python3.12.exe',
      'node18',
      'x.msc',
      'x.cpl',
    ]) {
      expect(appOpenRisk({ name }), name).toBe('high');
    }
    expect(appOpenRisk({ name: '"powershell"' })).toBe('high');
    expect(appOpenRisk({ name: "'cmd.exe'" })).toBe('high');
    expect(appOpenRisk({ name: 'shell:AppsFolder\\Microsoft.WindowsTerminal_8wekyb3d8bbwe!App' })).toBe('high');
    expect(appOpenRisk({ name: 'shell:Desktop' })).toBe('low');
    expect(appOpenRisk({ name: '\\\\localhost\\C$\\Users\\x\\tool' })).toBe('high');
    expect(appOpenRisk({ name: '\\\\?\\C:\\Users\\x\\tool' })).toBe('high');
    expect(appOpenRisk({ name: path.join(projectFolder, 'tool') })).toBe('high');
    // A real file reached through its quoted path is judged on where it really is.
    expect(appOpenRisk({ name: `"${path.join(os.homedir(), 'x')}"` })).toBe('high');
  });

  it('feeds the policy: powershell with args confirms, notepad allows', async () => {
    run('DELETE FROM assistant_jobs');
    const tool = get('app.open')!;
    const ctx = { ...job(), userId: makeUser().id, status: 'running' as const };
    stop.clear();
    const risky = await decide(tool, tool.input.parse({ name: 'powershell', args: ['-c', 'x'] }), ctx);
    expect(risky.kind).toBe('confirm');
    expect((await decide(tool, tool.input.parse({ name: 'notepad' }), ctx)).kind).toBe('allow');
  });
});

describe('clipboard tools', () => {
  it('reads, reports empty, and sets', async () => {
    host.answers['clipboard.get'] = { text: 'hi' };
    expect((await call('clipboard.get')).text).toBe('hi');
    host.answers['clipboard.get'] = { text: '' };
    expect((await call('clipboard.get')).text).toBe('(clipboard is empty)');
    expect((await call('clipboard.set', { text: 'abc' })).text).toBe('Clipboard set (3 characters).');
  });
});
