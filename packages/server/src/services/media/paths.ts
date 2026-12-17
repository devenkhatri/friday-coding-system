import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RunRow } from '../../db/rows.js';
import { MediaError } from './types.js';

// Where a media call may read and write: inside the run's own worktree and
// nowhere else. Checked twice - once on the path as written, and once on the
// real path of its deepest existing folder, because the video workspace links
// node_modules in as a junction and a write through it would land outside.

function runRoot(run: Pick<RunRow, 'workspace' | 'worktree'>): string {
  return path.resolve(run.workspace ?? run.worktree);
}

function within(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function realOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

export function insideRun(run: Pick<RunRow, 'workspace' | 'worktree'>, p: string, what: string): string {
  const root = runRoot(run);
  const abs = path.resolve(root, p);
  const refuse = () => new MediaError('bad_request', `${what} must be a path inside this run’s worktree; ${p} is not.`);
  if (!within(root, abs)) throw refuse();
  if (path.relative(root, abs).split(path.sep)[0].toLowerCase() === '.git') throw refuse();
  let probe = abs;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const realRoot = realOrSelf(root);
  const realProbe = realOrSelf(probe);
  if (realProbe !== realRoot && !within(realRoot, realProbe)) throw refuse();
  return abs;
}

// The path to write, given where it was asked for and what the vendor made: a
// file keeps the extension of what it actually is, so `--out s1.jpg` for a PNG
// becomes s1.png rather than a PNG misnamed as a JPEG.
export function withExtension(out: string, ext: string): string {
  const current = path.extname(out);
  if (current.toLowerCase() === ext.toLowerCase()) return out;
  return (current ? out.slice(0, -current.length) : out) + ext;
}

export function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', chunk => h.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}
