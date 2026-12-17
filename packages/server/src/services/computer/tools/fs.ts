import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { many, one } from '../../../db.js';
import { DATA_DIR, MEMORY_DIR, PROJECTS_DIR, ROOT } from '../../../env.js';
import { HttpError } from '../../../util.js';
import { nonEmptyString, z } from '../../../validate.js';
import { register, type ToolResult } from '../registry.js';

const MAX_READ_BYTES = 5 * 1024 * 1024;
const MAX_ENTRIES = 500;

interface ProjectDirRow {
  dir: string;
  root_path: string | null;
}

const projectFolder = (r: ProjectDirRow) => path.resolve(PROJECTS_DIR, r.root_path || r.dir);

// Every project's folder, whoever it belongs to.
export function projectFolders(): string[] {
  return many<ProjectDirRow>('SELECT dir, root_path FROM projects').map(projectFolder);
}

// What this person's jobs may touch. The instance owner gets the home folder and every project
// folder; an admin only the folders of the projects they belong to, plus the projects folder;
// anyone else only the folders of their own projects. An unknown user gets nothing.
function roots(userId: number): string[] {
  const role = one<{ role: string }>('SELECT role FROM users WHERE id = ?', userId)?.role;
  if (role === 'owner') {
    return [os.homedir(), PROJECTS_DIR, ...projectFolders()];
  }
  if (!role) return [];
  const mine = many<ProjectDirRow>(
    'SELECT p.dir, p.root_path FROM projects p JOIN project_members m ON m.project_id = p.id WHERE m.user_id = ?',
    userId,
  ).map(projectFolder);
  return role === 'admin' ? [PROJECTS_DIR, ...mine] : mine;
}

// Folders that hold secrets or run code at login: refused even inside an allowed root.
function offLimits(): string[] {
  const home = os.homedir();
  return [
    DATA_DIR,
    path.join(DATA_DIR, 'browser-profile'),
    ROOT,
    MEMORY_DIR,
    path.join(PROJECTS_DIR, '.friday'),
    path.join(home, '.ssh'),
    path.join(home, '.claude'),
    path.join(home, '.aws'),
    path.join(home, '.gnupg'),
    path.join(home, '.config', 'gh'),
    path.join(home, 'AppData', 'Roaming', '@friday'),
    path.join(home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data'),
    path.join(home, 'AppData', 'Local', 'Microsoft', 'Edge', 'User Data'),
    path.join(home, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'),
    path.join(home, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Recent'),
  ];
}

// The real path of the deepest ancestor that exists, with the rest appended, so a
// symlink or junction inside an allowed folder cannot lead out of it.
// Null when an ancestor exists but cannot be resolved (a dangling link): never guess past it.
function realish(p: string): string | null {
  let existing = p;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(existing), ...[...rest].reverse());
    } catch {
      try {
        fs.lstatSync(existing);
        return null; // it is there, yet cannot be resolved
      } catch {
        // truly missing: look one level up
      }
      const parent = path.dirname(existing);
      if (parent === existing) return p;
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);

const realRoot = (root: string) => norm(realish(path.resolve(root)) ?? path.resolve(root));

function within(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function inRoots(real: string, rootList: string[]): boolean {
  const target = norm(real);
  return rootList.some(root => within(target, realRoot(root)));
}

// Only the checkout is carved: the projects folder (and project folders someone chose inside it)
// stay usable under ROOT. Nothing else is ever carved, so a project whose folder is ~/.ssh,
// DATA_DIR, the memory folder or the browser profile stays off limits.
function isOffLimits(real: string): boolean {
  const target = norm(real);
  const checkout = realRoot(ROOT);
  const carved = [PROJECTS_DIR, ...projectFolders()].map(realRoot);
  return offLimits().some(folder => {
    const f = realRoot(folder);
    if (!within(target, f)) return false;
    if (f !== checkout) return true;
    return !carved.some(r => within(r, f) && within(target, r));
  });
}

// True when the path is, or holds, an off-limits folder: moving it would carry the secrets along.
function holdsOffLimits(real: string): boolean {
  const target = norm(real);
  return offLimits().some(folder => within(realRoot(folder), target));
}

export function allowedPath(p: string, userId: number): string {
  const resolved = path.resolve(p);
  const rootList = roots(userId);
  const refuse = () => new HttpError(403, `${p} is outside the folders Friday may touch`);
  const forbid = () => new HttpError(403, 'that folder is off limits');
  const real = realish(resolved);
  if (real === null || !inRoots(real, rootList)) throw refuse();
  if (isOffLimits(real)) throw forbid();
  // A leaf that is itself a link must point inside too; a dangling one is refused outright.
  let isLink = false;
  try {
    isLink = fs.lstatSync(resolved).isSymbolicLink();
  } catch {
    // the leaf does not exist yet
  }
  if (isLink) {
    let target: string;
    try {
      target = fs.realpathSync.native(resolved);
    } catch {
      throw refuse();
    }
    if (!inRoots(target, rootList)) throw refuse();
    if (isOffLimits(target)) throw forbid();
  }
  return resolved;
}

const target = nonEmptyString(1000);

// Files the system will run: writing one is as good as running a command.
const SCRIPT_EXTENSIONS = new Set([
  'bat',
  'cmd',
  'ps1',
  'vbs',
  'vbe',
  'js',
  'jse',
  'wsf',
  'wsh',
  'exe',
  'dll',
  'msi',
  'scr',
  'reg',
  'hta',
  'lnk',
  'py',
  'sh',
]);

// The path is resolved first, so a drive-relative 'C:x.ps1' is read as the file it names. Windows
// ignores trailing dots and spaces, and a ':stream' suffix there is not part of the name.
function isScript(p: string): boolean {
  const named = path.basename(path.resolve(p));
  const base = (process.platform === 'win32' ? named.split(':')[0] : named).replace(/[. ]+$/, '');
  const ext = path.extname(base).slice(1).toLowerCase();
  return SCRIPT_EXTENSIONS.has(ext);
}

// These tools are synchronous underneath; a throw still has to reach the caller as a rejection.
function settle(fn: () => ToolResult): Promise<ToolResult> {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
}

export function registerFsTools(): void {
  register({
    name: 'fs.list',
    description: 'List a folder: one entry per line, folders end with a slash.',
    risk: 'low',
    input: z.object({ path: target }),
    run: ({ path: p }, job) =>
      settle(() => {
        const dir = allowedPath(p, job.userId);
        const lines = fs
          .readdirSync(dir, { withFileTypes: true })
          .map(e => {
            if (e.isDirectory()) return `${e.name}/`;
            let size = 0;
            try {
              size = fs.statSync(path.join(dir, e.name)).size;
            } catch {
              // a broken link still lists
            }
            return `${e.name} (${size} bytes)`;
          })
          .sort();
        const shown = lines.slice(0, MAX_ENTRIES);
        if (lines.length > MAX_ENTRIES) shown.push(`(and ${lines.length - MAX_ENTRIES} more)`);
        return { text: shown.join('\n') || '(empty folder)' };
      }),
  });

  register({
    name: 'fs.read',
    description: 'Read a text file, cut to max characters.',
    risk: 'low',
    input: z.object({ path: target, max: z.number().int().min(1).max(200000).default(20000) }),
    run: ({ path: p, max }, job) =>
      settle(() => {
        const file = allowedPath(p, job.userId);
        if (fs.statSync(file).size > MAX_READ_BYTES) throw new HttpError(400, `${p} is too large to read`);
        return { text: fs.readFileSync(file, 'utf8').slice(0, max) };
      }),
  });

  register({
    name: 'fs.write',
    description: 'Write a text file, creating missing folders and replacing any existing file.',
    risk: 'medium',
    riskOf: ({ path: p }) => (isScript(p) ? 'high' : 'medium'),
    input: z.object({ path: target, content: z.string().max(1_000_000) }),
    run: ({ path: p, content }, job) =>
      settle(() => {
        const file = allowedPath(p, job.userId);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, 'utf8');
        return { text: `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${p}.` };
      }),
  });

  register({
    name: 'fs.move',
    description: 'Move or rename a file or folder.',
    risk: 'medium',
    riskOf: ({ to }) => (isScript(to) ? 'high' : 'medium'),
    input: z.object({ from: target, to: target }),
    run: ({ from, to }, job) =>
      settle(() => {
        const src = allowedPath(from, job.userId);
        const dst = allowedPath(to, job.userId);
        for (const end of [src, dst]) {
          if (holdsOffLimits(realish(end) ?? end)) throw new HttpError(403, 'that folder is off limits');
        }
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.renameSync(src, dst);
        return { text: `Moved ${from} to ${to}.` };
      }),
  });

  register({
    name: 'fs.delete',
    description: 'Delete a file or an empty folder.',
    risk: 'high',
    input: z.object({ path: target }),
    run: ({ path: p }, job) =>
      settle(() => {
        const file = allowedPath(p, job.userId);
        if (fs.lstatSync(file).isDirectory()) {
          if (fs.readdirSync(file).length > 0) throw new HttpError(400, 'refusing to delete a non-empty folder');
          fs.rmdirSync(file);
        } else {
          fs.unlinkSync(file);
        }
        return { text: `Deleted ${p}.` };
      }),
  });
}
