import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { insert, many, one } from '../db.js';
import type { ProjectRow, RepoRow } from '../db/rows.js';
import { VIDEO_TEMPLATE_DIR, projectDir } from '../env.js';
import { emitState } from '../sse.js';
import { HttpError, errorMessage, nowIso } from '../util.js';
import { readBytes } from './docs/core.js';
import { brandKit, brandNotes, stageBrandKit } from './docsBrand.js';
import * as gitops from './gitops.js';

// The hidden per-project video repository: Friday scaffolds it from
// packages/server/video-template/, registers it with the repository role
// 'video' (which every product-repository counting site excludes, see
// services/repos.ts isProductRepo) and never offers it as a choice. It holds
// code only - kit files and renders are ignored by its .gitignore.
// See docs/video-plan.md, Sub-project 2, "The repository".

export const VIDEO_REPO_NAME = 'Video workspace';
const VIDEO_DIR = 'video';
// Where the brand kit is staged inside a worktree, under the template's public/.
const KIT_DIR = 'brand';

// ---------- the theme ----------

// The shape of src/theme.ts in the template (video-template/src/brand.ts owns
// the contract; the template derives background, text, muted and accent roles
// from the palette itself). Regenerated at every run start by stageKitInto().
export type ThemePace = 'slow' | 'measured' | 'fast';

export interface ThemeFont {
  // The name as written in the brand notes; '' means a system face.
  family: string;
  // The uploaded font files this name matched, relative to the template's
  // public/ folder (so `staticFile(file)` finds them); empty when none matched.
  files: string[];
}

export interface Theme {
  origin: 'notes' | 'fallback';
  // Every valid `name: #hex` line of the notes' Colours section, in order; the first is the primary.
  palette: { name: string; hex: string }[];
  fonts: { display: ThemeFont; body: ThemeFont };
  pace?: ThemePace;
}

export const NEUTRAL_THEME: Theme = {
  origin: 'fallback',
  palette: [],
  fonts: {
    display: { family: '', files: [] },
    body: { family: '', files: [] },
  },
};

// The template's isHex accepts only #rgb and #rrggbb.
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const COLOUR_LINE = /^\s*(?:[-*]\s+)?([A-Za-z][\w -]{0,40}?)\s*:\s*(#[0-9a-zA-Z]+)\s*$/;
const FONT_LINE = /^\s*(?:[-*]\s+)?(display|body)\s*:\s*(.+?)\s*$/i;
const PACE_LINE = /^\s*(?:[-*]\s+)?pace\s*:\s*(slow|measured|fast)\b/i;

function sectionsOf(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of text.split(/\r?\n/)) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) {
      current = [];
      out.set(h[1].toLowerCase(), current);
    } else if (current) current.push(line);
  }
  return out;
}

const alnum = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

// A font name matches an uploaded font when either normalised name contains the
// other: "Inter" finds Inter-Regular.ttf, "Playfair Display" finds
// PlayfairDisplay-Bold.otf. `files` are [display name, path under public/].
function matchFonts(family: string, files: { name: string; file: string }[]): string[] {
  const want = alnum(family);
  if (!want) return [];
  return files
    .filter(f => {
      const have = alnum(f.name);
      return have && (have.includes(want) || want.includes(have));
    })
    .map(f => f.file);
}

// Parse the brand notes document. Pure: `fontFiles` says which font files exist
// in the kit. A missing section, an invalid hex, or a placeholder such as
// "(font name)" is skipped; when nothing usable is found the theme is the
// fallback.
export function parseThemeNotes(text: string, fontFiles: { name: string; file: string }[] = []): Theme {
  const sections = sectionsOf(text);
  const find = (prefix: string): string[] => {
    for (const [name, lines] of sections) if (name.startsWith(prefix)) return lines;
    return [];
  };

  const palette: Theme['palette'] = [];
  for (const line of [...find('colour'), ...find('color')]) {
    const m = COLOUR_LINE.exec(line);
    if (!m || !HEX.test(m[2])) continue;
    const name = m[1].trim().toLowerCase();
    if (!palette.some(c => c.name === name)) palette.push({ name, hex: m[2].toLowerCase() });
  }

  const fonts: Theme['fonts'] = {
    display: { family: '', files: [] },
    body: { family: '', files: [] },
  };
  let fontSeen = false;
  for (const line of find('typography')) {
    const m = FONT_LINE.exec(line);
    if (!m) continue;
    const family = m[2].replace(/^["']|["']$/g, '').trim();
    if (!family || family.startsWith('(')) continue;
    fonts[m[1].toLowerCase() as 'display' | 'body'] = { family, files: matchFonts(family, fontFiles) };
    fontSeen = true;
  }

  let pace: ThemePace | undefined;
  for (const line of find('motion')) {
    const m = PACE_LINE.exec(line);
    if (m) pace = m[1].toLowerCase() as ThemePace;
  }

  const theme: Theme = { origin: palette.length || fontSeen ? 'notes' : 'fallback', palette, fonts };
  if (pace) theme.pace = pace;
  return theme;
}

// The project's theme from its brand notes document; the fallback without them.
export function themeFromNotes(projectId: number): Theme {
  const notes = brandNotes(projectId);
  if (!notes) return NEUTRAL_THEME;
  let text = '';
  try {
    text = readBytes(notes).toString('utf8');
  } catch {
    return NEUTRAL_THEME;
  }
  const fontFiles = brandKit(projectId)
    .filter(d => d.part === 'font')
    .map(d => ({ name: d.filename.replace(/\.[^.]+$/, '') || d.title, file: `${KIT_DIR}/font/${d.filename}` }));
  return parseThemeNotes(text, fontFiles);
}

// The text of src/theme.ts, typed against the template's own `Theme`.
export function themeSource(theme: Theme): string {
  return [
    '// Generated by Friday from the brand notes at every run start; edits here are overwritten.',
    "import type { Theme } from './brand';",
    '',
    `export const theme: Theme = ${JSON.stringify(theme, null, 2)};`,
    '',
  ].join('\n');
}

// ---------- the repository ----------

export function videoRepoFor(projectId: number): RepoRow | null {
  return one<RepoRow>("SELECT * FROM repos WHERE project_id = ? AND role = 'video' ORDER BY id LIMIT 1", projectId);
}

export function allVideoRepos(): RepoRow[] {
  return many<RepoRow>("SELECT * FROM repos WHERE role = 'video' ORDER BY id");
}

const SKIP_WHEN_COPYING = new Set(['node_modules', 'out', '.git']);

function copyTemplate(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (SKIP_WHEN_COPYING.has(entry.name)) continue;
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) copyTemplate(src, dest);
    else fs.copyFileSync(src, dest);
  }
}

const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function runInDir(cmd: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, windowsHide: true, shell: process.platform === 'win32', stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(' ')} exited ${code}`))));
  });
}

// Install the template's dependencies and fetch the Remotion browser, so the
// first render does not stall. The Health step runs the same two commands.
export async function installDependencies(dir: string): Promise<void> {
  await runInDir(npmBin, ['install', '--no-audit', '--no-fund'], dir);
  await runInDir(npmBin, ['exec', '--', 'remotion', 'browser', 'ensure'], dir);
}

// The installs still running, by workspace folder, so a worktree made while one
// is in flight can link the finished node_modules once it lands instead of
// stalling the task's start on it (runner/videoWorkspace.ts).
const installs = new Map<string, Promise<void>>();

export function installInFlight(dir: string): Promise<void> | null {
  return installs.get(path.resolve(dir)) ?? null;
}

export interface EnsureVideoRepoOpts {
  // Do not wait for the dependency install: the repository is registered and
  // returned at once and the install carries on behind it. A person pressing
  // Generate for a project's first video must not stare at a spinner for the
  // minutes npm takes, and the storyboard stage needs no dependencies at all.
  deferInstall?: boolean;
  // Where the template is copied from; tests point it at a small fixture.
  templateDir?: string;
  // Replaces the inline dependency install; tests stub it.
  install?: (dir: string) => Promise<void>;
}

const IDENTITY = ['-c', 'user.name=Friday', '-c', 'user.email=friday@localhost'];

// The project's video repository, scaffolded on first use. Idempotent: a project
// that has one gets it back unchanged.
export async function ensureVideoRepo(projectId: number, opts: EnsureVideoRepoOpts = {}): Promise<RepoRow> {
  const existing = videoRepoFor(projectId);
  if (existing) return existing;
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId);
  if (!project) throw new HttpError(404, 'project not found');

  const template = opts.templateDir ?? VIDEO_TEMPLATE_DIR;
  if (!fs.existsSync(template)) throw new HttpError(500, 'the video template is missing from this install');
  const dir = path.join(projectDir(project), VIDEO_DIR);
  if (fs.existsSync(path.join(dir, '.git'))) {
    throw new HttpError(400, `${dir} already holds a repository that is not registered as the video workspace`);
  }

  try {
    copyTemplate(template, dir);
    await gitops.git(['init', '-b', 'main'], dir);
    await gitops.git(['add', '-A'], dir);
    await gitops.git([...IDENTITY, 'commit', '-m', 'Scaffold video workspace'], dir);
  } catch (err) {
    throw new HttpError(500, `could not scaffold the video workspace: ${errorMessage(err)}`);
  }

  const id = insert('repos', {
    project_id: projectId,
    name: VIDEO_REPO_NAME,
    path: dir,
    default_branch: 'main',
    has_remote: 0,
    created_at: nowIso(),
    source: 'local',
    is_reference: 0,
    last_synced_at: null,
    role: 'video',
    consumes: '[]',
    role_source: 'set',
  });
  emitState({ project_id: projectId });

  // Inline and slower when the Health step never ran; a failure here leaves the
  // repository registered and the step (or the next run) to finish the install.
  const key = path.resolve(dir);
  const install = Promise.resolve()
    .then(() => (opts.install ?? installDependencies)(dir))
    .catch(() => {
      /* the Health step retries it */
    })
    .finally(() => installs.delete(key));
  installs.set(key, install);
  if (!opts.deferInstall) await install;
  return one<RepoRow>('SELECT * FROM repos WHERE id = ?', id)!;
}

// Stage the brand kit into a worktree of the video repository and write the
// theme the template consumes. Returns the kit's file lines for the prompt.
export function stageKitInto(projectId: number, worktree: string): string[] {
  const lines = stageBrandKit(projectId, path.join(worktree, 'public', KIT_DIR));
  const file = path.join(worktree, 'src', 'theme.ts');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, themeSource(themeFromNotes(projectId)));
  return lines;
}

// ---------- the Health step ----------

// The template's package.json engines (its render script imports TypeScript
// through Node's type stripping).
export const VIDEO_NODE_MIN = [22, 18] as const;

export function nodeMeetsVideoEngine(version: string = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > VIDEO_NODE_MIN[0] || (major === VIDEO_NODE_MIN[0] && minor >= VIDEO_NODE_MIN[1]);
}

// A workspace is ready when its dependencies are installed and the Remotion
// browser has been downloaded (it lands under node_modules/.remotion).
export function workspaceReady(repoPath: string): boolean {
  return (
    fs.existsSync(path.join(repoPath, 'node_modules', 'remotion')) &&
    fs.existsSync(path.join(repoPath, 'node_modules', '.remotion'))
  );
}

// The video workspaces on this machine that still need the step.
export function workspacesNeedingSetup(): RepoRow[] {
  return allVideoRepos().filter(r => fs.existsSync(r.path) && !workspaceReady(r.path));
}
