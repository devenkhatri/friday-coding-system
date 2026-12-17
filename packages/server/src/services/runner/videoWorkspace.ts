import fs from 'node:fs';
import path from 'node:path';
import type { RepoRow } from '../../db/rows.js';
import type { WorkflowDef } from '../../workflow-schema.js';
import { errorMessage, truncate } from '../../util.js';
import { installInFlight, stageKitInto } from '../videoRepo.js';
import { targetOf } from '../workflowTarget.js';
import type { RunRow } from './state.js';
import { emitRunEvent } from './events.js';

// A worktree of the project's video repository (docs/video-plan.md,
// Sub-project 2, "The repository"), made ready before any stage runs in it,
// and the cut a finished video stage leaves behind. Split out of lifecycle.ts
// and stage.ts, which each call in here once.

// Where stageKitInto() puts the kit inside a video worktree, relative to it -
// the template's public/ folder, so a cut names a kit file as brand/<part>/<file>.
export const VIDEO_KIT_DIR = path.join('public', 'brand');

// The cut the render writes and the evidence item that reads it.
const CUT_DIR = 'out';
const CUT_MANIFEST = 'manifest.json';

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

// A worktree holds no node_modules of its own, so it borrows the repository's
// through a junction (a directory symlink off Windows); the render runs as a
// child process and writes only under the worktree, and the junction's target
// is written by nothing but npm install. Left alone when something is already
// there, and skipped until the repository's own install exists.
function linkNodeModules(run: RunRow, repo: RepoRow): string | null {
  const link = path.join(run.worktree, 'node_modules');
  const target = path.join(repo.path, 'node_modules');
  if (lstatOrNull(link)) return null;
  if (!fs.existsSync(target)) {
    // The first video of a project starts before npm has finished; link the
    // install the moment it lands, which is long before Produce needs it.
    const installing = installInFlight(repo.path);
    if (installing) {
      void installing.then(() => {
        try {
          linkNodeModules(run, repo);
        } catch {
          /* the render step says what is missing */
        }
      });
      return `The video workspace's dependencies are still installing (${target}); they are linked into this worktree when the install finishes, so wait for it before the check or the render.`;
    }
    return `The video workspace has no dependencies installed yet (${target}); run the video step on the Health page so the check and the render can run.`;
  }
  fs.symlinkSync(target, link, 'junction');
  // The template's .gitignore says node_modules/, which matches a directory
  // but not a link to one; info/exclude keeps the junction out of every commit.
  const gitDir = path.join(repo.path, '.git');
  if (lstatOrNull(gitDir)?.isDirectory()) {
    const exclude = path.join(gitDir, 'info', 'exclude');
    const existing = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
    if (!existing.split(/\r?\n/).includes('/node_modules')) {
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.appendFileSync(exclude, `${existing && !existing.endsWith('\n') ? '\n' : ''}/node_modules\n`);
    }
  }
  return null;
}

// Called from lifecycle.ts's executeLoop every time a loop enters a
// repository run, once its worktree exists: a no-op for anything but the video
// repository. The kit is staged and the theme regenerated on every entry, so a
// kit edited between the storyboard and its approval reaches Produce. Never
// fails the run: a stage in a half-prepared worktree says what is missing.
export function prepareVideoWorktree(run: RunRow, repo: RepoRow): void {
  if (repo.role !== 'video') return;
  const notes: string[] = [];
  try {
    const missing = linkNodeModules(run, repo);
    if (missing) notes.push(missing);
  } catch (err) {
    notes.push(`Could not link the video workspace's dependencies: ${truncate(errorMessage(err), 300)}`);
  }
  try {
    const files = stageKitInto(run.project_id, run.worktree);
    notes.push(
      files.length
        ? `Brand kit staged: ${files.length} file${files.length === 1 ? '' : 's'} under ${VIDEO_KIT_DIR}, theme written from the notes.`
        : 'This project has no brand kit files; the theme is written from the notes, or neutral without them.',
    );
  } catch (err) {
    notes.push(`Could not stage the brand kit: ${truncate(errorMessage(err), 300)}`);
  }
  for (const text of notes) emitRunEvent(run, { type: 'note', text });
}

// The evidence a finished stage of a video run hands to collectEvidence(): the
// stage's own items, plus the cut in out/ when the stage rendered one this
// time and named no recorded set itself - so a Produce (or revise) stage that
// forgot its evidence item still shows its cut as a set with a player and a
// still per scene. `since` is when the stage started; an older manifest is a
// previous cut and is not offered again.
export function withCutEvidence(run: RunRow, wf: WorkflowDef, raw: unknown, since?: string | null): unknown {
  if (targetOf(wf) !== 'video') return raw;
  const items: unknown[] = Array.isArray(raw) ? raw : [];
  const namesASet = items.some(i => !!i && typeof i === 'object' && ('dir' in i || 'manifest' in i));
  if (namesASet) return raw;
  const manifest = path.join(run.worktree, CUT_DIR, CUT_MANIFEST);
  const stat = lstatOrNull(manifest);
  if (!stat?.isFile()) return raw;
  if (since && stat.mtimeMs < Date.parse(since)) return raw;
  return [...items, { dir: CUT_DIR, manifest: CUT_MANIFEST }];
}
