import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostProcess } from '../host.js';
import { WINDOWS_HOST_SCRIPT } from './script.js';
import { spawnWindowsHost, windowsHostScriptPath, windowsHostSpawn } from './index.js';

let dirs: string[] = [];

function tempDir(): string {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-computer-')), 'nested', 'scripts');
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs) fs.rmSync(path.dirname(path.dirname(dir)), { recursive: true, force: true });
  dirs = [];
});

describe('spawnWindowsHost', () => {
  it('writes the script once, under a name carrying its hash, without starting anything', () => {
    const dir = tempDir();
    const host = spawnWindowsHost({ scriptDir: dir });
    expect(host).toBeInstanceOf(HostProcess);
    expect(host.platform).toBe('win32');
    expect(host.supported).toBe(false);
    expect(host.killsTree).toBe(false);

    const scriptPath = windowsHostScriptPath(dir);
    expect(path.basename(scriptPath)).toMatch(/^friday-computer-host-[0-9a-f]{8}\.ps1$/);
    expect(fs.readdirSync(dir)).toEqual([path.basename(scriptPath)]);
    expect(fs.readFileSync(scriptPath, 'utf8')).toBe('\uFEFF' + WINDOWS_HOST_SCRIPT);

    const before = fs.statSync(scriptPath).mtimeMs;
    spawnWindowsHost({ scriptDir: dir });
    expect(windowsHostScriptPath(dir)).toBe(scriptPath);
    expect(fs.readdirSync(dir)).toEqual([path.basename(scriptPath)]);
    expect(fs.statSync(scriptPath).mtimeMs).toBe(before);
  });

  it('starts powershell hidden with -File, leaving stdin free for the protocol', () => {
    const dir = tempDir();
    const spawn = windowsHostSpawn(dir);
    expect(spawn.command.toLowerCase()).toMatch(/powershell\.exe$/);
    expect(spawn.args).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-WindowStyle',
      'Hidden',
      '-File',
      windowsHostScriptPath(dir),
    ]);
  });
});

describe('WINDOWS_HOST_SCRIPT', () => {
  it('is plain ASCII, so Windows PowerShell reads it the same in any code page', () => {
    expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(WINDOWS_HOST_SCRIPT)).toBe(true);
  });

  it('keeps the C# in one FridayHost class and answers every protocol op', () => {
    expect(WINDOWS_HOST_SCRIPT).toContain('public static class FridayHost');
    for (const op of [
      'ping',
      'screen.shot',
      'ui.tree',
      'ui.find',
      'mouse.move',
      'mouse.click',
      'mouse.scroll',
      'keyboard.type',
      'keyboard.press',
      'window.list',
      'window.focus',
      'app.open',
      'clipboard.get',
      'clipboard.set',
      'release',
    ]) {
      expect(WINDOWS_HOST_SCRIPT).toContain(`'${op}'`);
    }
  });
});
