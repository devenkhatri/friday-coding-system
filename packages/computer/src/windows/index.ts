import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HostProcess, type HostSpawn } from '../host.js';
import { WINDOWS_HOST_SCRIPT } from './script.js';

export { WINDOWS_HOST_SCRIPT };

// The script is written under a name carrying its own hash, so an upgraded Friday never runs a stale copy.
export function windowsHostScriptPath(scriptDir: string): string {
  const hash = crypto.createHash('sha1').update(WINDOWS_HOST_SCRIPT).digest('hex').slice(0, 8);
  return path.join(scriptDir, `friday-computer-host-${hash}.ps1`);
}

function writeScript(scriptPath: string): void {
  if (fs.existsSync(scriptPath)) return;
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  // Written under a temporary name and renamed, so a concurrent start never runs half a file.
  // The byte order mark makes Windows PowerShell read it as UTF-8 rather than the ANSI code page.
  const temp = `${scriptPath}.${process.pid}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(temp, '\uFEFF' + WINDOWS_HOST_SCRIPT, 'utf8');
    fs.renameSync(temp, scriptPath);
    renamed = true;
  } catch (err) {
    // A concurrent start that renamed its copy into place first is fine; anything else is not.
    if (!fs.existsSync(scriptPath)) throw err;
  } finally {
    if (!renamed) fs.rmSync(temp, { force: true });
  }
}

function powershellPath(): string {
  const root = process.env.SystemRoot ?? process.env.windir;
  if (root) {
    const full = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (fs.existsSync(full)) return full;
  }
  return 'powershell.exe';
}

// Writes the script if missing and returns how to start it. `-File`, not `-Command -`,
// so stdin stays free for the JSON lines; hidden, because Friday never opens a console window.
export function windowsHostSpawn(scriptDir: string): HostSpawn {
  const scriptPath = windowsHostScriptPath(scriptDir);
  writeScript(scriptPath);
  return {
    command: powershellPath(),
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-WindowStyle',
      'Hidden',
      '-File',
      scriptPath,
    ],
  };
}

export function spawnWindowsHost(opts: { scriptDir: string; log?: (line: string) => void }): HostProcess {
  windowsHostSpawn(opts.scriptDir);
  return new HostProcess({
    platform: 'win32',
    // Again at every (re)start, in case a temp-folder clean-up removed the file meanwhile.
    spawn: () => windowsHostSpawn(opts.scriptDir),
    log: opts.log,
  });
}
