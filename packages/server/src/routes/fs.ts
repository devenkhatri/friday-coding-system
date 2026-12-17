import { Router } from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { requireInstanceAdmin } from '../auth.js';
import * as gitops from '../services/gitops.js';
import { HttpError, qstr, errorMessage } from '../util.js';
import { parseQuery, z } from '../validate.js';
import type { DirListing, FoundRepos, FsRoot } from '@friday/shared';

export const fsRouter = Router();

// requireDir keeps its own unknown-in, string-out contract - a folder path is
// never coerced or defaulted here, only handed through the query parser untouched.
// The one query shape both routes below share.
const dirQuery = z.object({ path: z.unknown() });

// Picking a project folder used to mean typing an absolute path from memory. The
// server runs on the same machine as the person choosing, so it can simply show
// them the folders - and, once a folder is chosen, the git repositories already
// inside it, which is almost always what the project is meant to contain.
//
// This reads the machine's filesystem, so it is instance-admin only; everyone
// else keeps the typed path. The desktop app has a native dialog and does not
// need the browser half at all, but it uses the scan.

// Directories never worth showing or descending into: build output, dependency
// trees and version-control internals, none of which is ever a project folder.
const SKIP = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  '.gradle',
  '.idea',
  '.vscode',
  'Pods',
  'DerivedData',
  '.terraform',
  'bin',
  'obj',
]);

const MAX_DEPTH = 3;
const MAX_REPOS = 100;
const MAX_VISITS = 4000;

const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const isRepo = (p: string): boolean => {
  // A worktree's .git is a file, not a directory, so test for existence only.
  try {
    return fs.existsSync(path.join(p, '.git'));
  } catch {
    return false;
  }
};

function requireDir(raw: unknown): string {
  const value = qstr(raw).trim();
  if (!value) throw new HttpError(400, 'a path is required');
  const resolved = path.resolve(value);
  if (!fs.existsSync(resolved)) throw new HttpError(404, `${resolved} does not exist`);
  if (!isDir(resolved)) throw new HttpError(400, `${resolved} is not a folder`);
  return resolved;
}

// The places a person is likely to keep code, plus every drive on Windows, so the
// browser opens somewhere useful instead of at the filesystem root.
fsRouter.get('/fs/roots', requireInstanceAdmin, (req, res) => {
  const home = os.homedir();
  const candidates = [
    { label: 'Home', path: home },
    { label: 'Desktop', path: path.join(home, 'Desktop') },
    { label: 'Documents', path: path.join(home, 'Documents') },
    { label: 'Projects', path: path.join(home, 'Projects') },
    { label: 'Code', path: path.join(home, 'code') },
    { label: 'Source', path: path.join(home, 'source') },
  ];
  if (process.platform === 'win32') {
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const drive = `${letter}:\\`;
      if (isDir(drive)) candidates.push({ label: drive, path: drive });
    }
  } else {
    candidates.push({ label: '/', path: '/' });
  }
  const seen = new Set<string>();
  const roots: FsRoot[] = candidates.filter(c => isDir(c.path) && !seen.has(c.path) && seen.add(c.path));
  res.json({ separator: path.sep, roots });
});

// One level of a folder: what is inside it, folders only, with the ones that are
// git repositories flagged so the shape of a code folder reads at a glance.
fsRouter.get('/fs/list', requireInstanceAdmin, (req, res) => {
  const { path: rawPath } = parseQuery(dirQuery, req.query);
  const dir = requireDir(rawPath ?? os.homedir());
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
    throw new HttpError(
      403,
      `cannot read ${dir}: ${code === 'EPERM' || code === 'EACCES' ? 'permission denied' : errorMessage(err)}`,
    );
  }
  const parent = path.dirname(dir);
  const listing: DirListing = {
    path: dir,
    parent: parent === dir ? null : parent,
    separator: path.sep,
    entries: entries
      .filter(e => e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name))
      .map(e => ({ name: e.name, path: path.join(dir, e.name), is_repo: isRepo(path.join(dir, e.name)) }))
      .sort((a, b) => Number(b.is_repo) - Number(a.is_repo) || a.name.localeCompare(b.name)),
  };
  res.json(listing);
});

// Every git repository inside a folder. The folder itself counts when it is one -
// somebody who points at a single checkout means that checkout - and a repo is
// never descended into, so submodules and nested worktrees are not offered as
// separate repos of their own.
export function findRepos(root: string): string[] {
  if (isRepo(root)) return [root];
  const found: string[] = [];
  let visits = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_DEPTH || found.length >= MAX_REPOS || visits >= MAX_VISITS) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= MAX_REPOS || visits >= MAX_VISITS) return;
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
      visits++;
      const child = path.join(dir, entry.name);
      if (isRepo(child)) found.push(child);
      else walk(child, depth + 1);
    }
  };
  walk(root, 1);
  return found;
}

// The repos a folder holds, ready to be shown as a checklist at project creation.
// Any authenticated user may scan a path they named: it reveals only which folders
// under it are git repos, which is the same thing creating the project would.
fsRouter.get('/fs/repos', async (req, res) => {
  const { path: rawPath } = parseQuery(dirQuery, req.query);
  const root = requireDir(rawPath);
  const paths = findRepos(root);
  const repos = await Promise.all(
    paths.map(async p => ({
      path: p,
      name: path.basename(p),
      // Shown so two repos with the same folder name are still tellable apart, and
      // so it is obvious which of them push anywhere.
      remote: await gitops.remoteUrl(p),
      default_branch: await gitops.defaultBranch(p).catch(() => 'main'),
    })),
  );
  const found: FoundRepos = {
    path: root,
    is_repo: paths.length === 1 && paths[0] === root,
    truncated: repos.length >= MAX_REPOS,
    repos: repos.sort((a, b) => a.name.localeCompare(b.name)),
  };
  res.json(found);
});
