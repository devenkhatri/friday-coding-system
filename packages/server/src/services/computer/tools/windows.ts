import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WindowInfo } from '@friday/computer';
import type { ToolRisk } from '@friday/shared';
import { PROJECTS_DIR } from '../../../env.js';
import { nonEmptyString, z } from '../../../validate.js';
import { register } from '../registry.js';
import { toView } from '../view.js';
import { projectFolders } from './fs.js';

// Programs that run what they are told, and file types the system runs when opened:
// opening one is a shell, so it needs a person's yes.
const SHELLS = new Set([
  'cmd',
  'powershell',
  'pwsh',
  'wscript',
  'cscript',
  'mshta',
  'rundll32',
  'regsvr32',
  'wsl',
  'bash',
  'sh',
  'node',
  'python',
  'python3',
  'py',
  'msiexec',
  'reg',
  'schtasks',
  'certutil',
  'bitsadmin',
  'curl',
  'wget',
  'wt',
  'windowsterminal',
  'terminal',
  'powershell_ise',
  'conhost',
]);
const RUNNABLE = new Set([
  'bat',
  'cmd',
  'ps1',
  'vbs',
  'vbe',
  'js',
  'jse',
  'wsf',
  'wsh',
  'msi',
  'scr',
  'reg',
  'hta',
  'lnk',
  'py',
  'msc',
  'cpl',
]);

const lower = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);

function under(target: string, folder: string): boolean {
  const t = lower(path.resolve(target));
  const f = lower(path.resolve(folder));
  return t === f || t.startsWith(f.endsWith(path.sep) ? f : f + path.sep);
}

const SHELL_WORDS = ['powershell', 'terminal', 'commandprompt', 'cmd', 'bash', 'wsl', 'conhost'];

// A name starting with python or node is an interpreter whatever its version suffix.
const isInterpreter = (stem: string) => stem.startsWith('python') || stem.startsWith('node');

// The canonical form of a path: resolved, with links and junctions followed when it exists.
function canonical(name: string): string {
  const full = path.resolve(name);
  try {
    return fs.realpathSync.native(full);
  } catch {
    return full;
  }
}

// app.open with arguments, a shell, a script or an executable in a folder anyone can write to
// is a command in disguise; a plain program name stays low.
export function appOpenRisk({ name: raw, args }: { name: string; args?: string[] }): ToolRisk {
  if (args && args.length > 0) return 'high';
  const name = raw.trim().replace(/^["']+|["']+$/g, '');
  // A shell: URI is a launcher for the shell folders and, through them, for terminals.
  if (/^shell:/i.test(name)) return /terminal|powershell|cmd/i.test(name.slice(6)) ? 'high' : 'low';
  // A drive-relative name (C:cmd.exe) is read without its drive before the basename is taken.
  const undriven = /^[a-z]:[^\\/]/i.test(name) ? name.slice(2) : name;
  const base = (undriven.split(/[/\\]/).pop() ?? '').split(':')[0].replace(/[. ]+$/, '');
  const ext = path.extname(base).slice(1).toLowerCase();
  const stem = (ext ? base.slice(0, -(ext.length + 1)) : base).toLowerCase();
  // Start Menu display names carry spaces ("Windows PowerShell", "Command Prompt", "Git Bash").
  const squashed = stem.replace(/[\s._-]/g, '');
  if (SHELLS.has(stem) || SHELLS.has(squashed) || isInterpreter(squashed) || RUNNABLE.has(ext)) return 'high';
  if (SHELL_WORDS.some(word => squashed.includes(word))) return 'high';
  const isPath = /[/\\]/.test(name) || path.isAbsolute(name);
  if (isPath) {
    // A UNC or device path is an alias of a local one (localhost C$ shares, the \\?\ prefix).
    if (name.startsWith('\\\\') || name.startsWith('//')) return 'high';
    const writable = [os.homedir(), os.tmpdir(), PROJECTS_DIR, ...projectFolders()];
    const real = canonical(name);
    const folders = writable.flatMap(folder => [folder, canonical(folder)]);
    if (folders.some(folder => under(name, folder) || under(real, folder))) return 'high';
  }
  return 'low';
}

export function registerWindowTools(): void {
  register({
    name: 'window.list',
    description: 'List the open windows with their handles and bounds in screenshot pixels.',
    risk: 'low',
    input: z.object({}),
    run: async (_input, job) => {
      const out = (await job.host.call('window.list', {})) as { windows?: WindowInfo[] } | WindowInfo[];
      const windows = Array.isArray(out) ? out : (out?.windows ?? []);
      if (windows.length === 0) return { text: 'No windows are open.' };
      const lines = windows.map(w => {
        const r = toView(job.host, w);
        return `handle ${w.handle}: "${w.title}" (${w.process}) [${r.x},${r.y} ${r.w}x${r.h}]${w.foreground ? ' foreground' : ''}`;
      });
      return { text: lines.join('\n') };
    },
  });

  register({
    name: 'window.focus',
    description: 'Bring a window to the front by its handle from window.list.',
    risk: 'low',
    input: z.object({ handle: z.number().int() }),
    run: async ({ handle }, job) => {
      await job.host.call('window.focus', { handle });
      return { text: `Focused window ${handle}.` };
    },
  });

  register({
    name: 'app.open',
    description: 'Open an application, file or Start menu entry by name, with optional arguments.',
    risk: 'low',
    riskOf: appOpenRisk,
    input: z.object({
      name: nonEmptyString(260),
      args: z.array(z.string().max(1000)).max(20).optional(),
    }),
    run: async ({ name, args }, job) => {
      const out = (await job.host.call('app.open', args ? { name, args } : { name })) as { pid?: number } | undefined;
      const pid = out?.pid;
      return { text: `Opened ${name}${pid ? ` (pid ${pid})` : ''}.` };
    },
  });
}
