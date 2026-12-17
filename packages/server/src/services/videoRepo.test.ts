import { test, vi, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { one, run as exec } from '../db.js';
import type { RepoRow } from '../db/rows.js';
import { PROJECTS_DIR, VIDEO_TEMPLATE_DIR } from '../env.js';
import { makeProject, makeRepo } from '../test/fixtures.js';
import * as docs from './docs.js';
import * as gitops from './gitops.js';
import {
  NEUTRAL_THEME,
  ensureVideoRepo,
  installInFlight,
  parseThemeNotes,
  stageKitInto,
  themeFromNotes,
  themeSource,
  nodeMeetsVideoEngine,
  videoRepoFor,
  workspaceReady,
  workspacesNeedingSetup,
} from './videoRepo.js';

vi.setConfig({ testTimeout: 30_000 });

const scratch: string[] = [];
const projects: number[] = [];

function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(d);
  return d;
}

// A small stand-in for packages/server/video-template/, so these tests do not
// depend on the real template being finished.
function fixtureTemplate(): string {
  const dir = tmp('video-template-');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules', 'skipme'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"video"}\n');
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export {};\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\nout/\npublic/brand/\n');
  return dir;
}

function project(): { id: number; dir: string } {
  const p = makeProject({ onDisk: true });
  projects.push(p.id);
  return p;
}

afterEach(() => {
  for (const d of scratch.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  for (const id of projects.splice(0)) {
    docs.removeAllForProject(id);
    exec('DELETE FROM repos WHERE project_id = ?', id);
    exec('DELETE FROM projects WHERE id = ?', id);
  }
});

const NOTES = [
  '# Brand notes',
  '',
  '## Colours',
  'One `name: #hex` per line. The first colour is the primary.',
  'Brand Red: #E63946',
  'background: #0B0B0F',
  'text: #FFFFFF',
  'broken: #zzz',
  'nohash: 123456',
  '',
  '## Typography',
  'Display: Playfair Display',
  'Body: Inter',
  '',
  '## Voice and tone',
  'primary: #111111',
  '',
].join('\n');

function addNotes(projectId: number, text: string): void {
  docs.create(projectId, {
    title: 'Brand notes',
    data: Buffer.from(text),
    filename: 'brand-notes.md',
    mediaType: 'text/markdown',
    userId: null,
    kind: 'brand',
    part: 'notes',
  });
}

function addFont(projectId: number, filename: string): void {
  docs.create(projectId, {
    title: filename,
    data: Buffer.from('font bytes'),
    filename,
    mediaType: 'font/ttf',
    userId: null,
    kind: 'brand',
    part: 'font',
  });
}

test('ensureVideoRepo scaffolds a hidden repository registered with role video', async () => {
  const p = project();
  const installed: string[] = [];
  const repo = await ensureVideoRepo(p.id, {
    templateDir: fixtureTemplate(),
    install: async dir => void installed.push(dir),
  });

  assert.equal(repo.path, path.join(PROJECTS_DIR, p.dir, 'video'));
  assert.equal(repo.name, 'Video workspace');
  assert.equal(repo.role, 'video');
  assert.equal(repo.role_source, 'set');
  assert.equal(repo.source, 'local');
  assert.equal(repo.has_remote, 0);
  assert.equal(repo.is_reference, 0);
  assert.deepEqual(installed, [repo.path]);

  assert.ok(fs.existsSync(path.join(repo.path, 'package.json')));
  assert.ok(fs.existsSync(path.join(repo.path, 'src', 'index.ts')));
  assert.ok(!fs.existsSync(path.join(repo.path, 'node_modules')), 'node_modules is never copied from the template');
  assert.ok(await gitops.isGitRepo(repo.path));
  const log = await gitops.git(['log', '--format=%s'], repo.path);
  assert.equal(log.stdout.trim(), 'Scaffold video workspace');
  assert.equal(await gitops.currentBranch(repo.path), 'main');
});

test('ensureVideoRepo is idempotent and finds the repository by role', async () => {
  const p = project();
  const opts = { templateDir: fixtureTemplate(), install: async () => {} };
  const first = await ensureVideoRepo(p.id, opts);
  const second = await ensureVideoRepo(p.id, opts);
  assert.equal(second.id, first.id);
  assert.equal(videoRepoFor(p.id)?.id, first.id);
  assert.equal(
    one<{ n: number }>("SELECT COUNT(*) AS n FROM repos WHERE project_id = ? AND role = 'video'", p.id)?.n,
    1,
  );
});

// The Videos tab's Generate opens the task at once: the install carries on
// behind the returned repository instead of holding the request for minutes.
test('deferInstall returns the repository before the install finishes, and exposes it while it runs', async () => {
  const p = project();
  let finish: () => void = () => {};
  const gate = new Promise<void>(resolve => (finish = resolve));
  const repo = await ensureVideoRepo(p.id, {
    templateDir: fixtureTemplate(),
    install: () => gate,
    deferInstall: true,
  });
  const running = installInFlight(repo.path);
  assert.ok(running, 'the install is still in flight');
  finish();
  await running;
  assert.equal(installInFlight(repo.path), null, 'and forgotten once it lands');
});

test('a failed install leaves the repository registered for the Health step to finish', async () => {
  const p = project();
  const repo = await ensureVideoRepo(p.id, {
    templateDir: fixtureTemplate(),
    install: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(videoRepoFor(p.id)?.id, repo.id);
});

test('ensureVideoRepo refuses a missing template and an unknown project', async () => {
  const p = project();
  await assert.rejects(ensureVideoRepo(p.id, { templateDir: path.join(tmp('none-'), 'nope') }), /template/);
  await assert.rejects(ensureVideoRepo(999_999, { templateDir: fixtureTemplate() }), /project not found/);
  assert.equal(videoRepoFor(p.id), null);
});

test('parseThemeNotes lifts the palette in order and matches fonts to font files', () => {
  const theme = parseThemeNotes(NOTES + '\n## Motion\n- Pace: Fast\n', [
    { name: 'PlayfairDisplay-Bold', file: 'brand/font/PlayfairDisplay-Bold.ttf' },
    { name: 'PlayfairDisplay-Regular', file: 'brand/font/PlayfairDisplay-Regular.ttf' },
    { name: 'Other', file: 'brand/font/Other.ttf' },
  ]);
  assert.deepEqual(theme, {
    origin: 'notes',
    // Invalid hex values and lines outside the Colours section are ignored.
    palette: [
      { name: 'brand red', hex: '#e63946' },
      { name: 'background', hex: '#0b0b0f' },
      { name: 'text', hex: '#ffffff' },
    ],
    fonts: {
      display: {
        family: 'Playfair Display',
        files: ['brand/font/PlayfairDisplay-Bold.ttf', 'brand/font/PlayfairDisplay-Regular.ttf'],
      },
      body: { family: 'Inter', files: [] },
    },
    pace: 'fast',
  });
});

test('parseThemeNotes falls back for missing sections and placeholders', () => {
  assert.deepEqual(parseThemeNotes(''), NEUTRAL_THEME);
  assert.deepEqual(parseThemeNotes('# Brand notes\n\n## Voice and tone\nWarm.\n'), NEUTRAL_THEME);
  const untouched = parseThemeNotes(
    '## Colours\nprimary: #12\n\n## Typography\nDisplay: (font name)\nBody: \n\n## Motion\n- Pace: (slow, measured, fast)\n',
  );
  assert.deepEqual(untouched, NEUTRAL_THEME);
  const partial = parseThemeNotes('## Colours\naccent: #abc\n');
  assert.equal(partial.origin, 'notes');
  assert.deepEqual(partial.palette, [{ name: 'accent', hex: '#abc' }]);
  assert.equal(partial.pace, undefined);
});

test('themeFromNotes reads the project notes and matches uploaded fonts; fallback without notes', () => {
  const p = project();
  assert.deepEqual(themeFromNotes(p.id), NEUTRAL_THEME);
  addNotes(p.id, NOTES);
  addFont(p.id, 'Inter-Regular.ttf');
  const theme = themeFromNotes(p.id);
  assert.equal(theme.palette[0].hex, '#e63946');
  assert.deepEqual(theme.fonts.body, { family: 'Inter', files: ['brand/font/Inter-Regular.ttf'] });
});

test('stageKitInto stages the kit under public/brand and writes src/theme.ts', () => {
  const p = project();
  addNotes(p.id, NOTES);
  addFont(p.id, 'Inter-Regular.ttf');
  const wt = tmp('video-wt-');
  const lines = stageKitInto(p.id, wt);

  assert.equal(lines.length, 2);
  assert.ok(fs.existsSync(path.join(wt, 'public', 'brand', 'notes', 'brand-notes.md')));
  assert.ok(fs.existsSync(path.join(wt, 'public', 'brand', 'font', 'Inter-Regular.ttf')));
  const source = fs.readFileSync(path.join(wt, 'src', 'theme.ts'), 'utf8');
  assert.match(source, /export const theme: Theme = /);
  assert.match(source, /"hex": "#e63946"/);
  // Every font path resolves to a staged file under public/.
  for (const m of source.matchAll(/"(brand\/font\/[^"]+)"/g)) {
    assert.ok(fs.existsSync(path.join(wt, 'public', m[1])), m[1]);
  }
});

test('stageKitInto with no kit still writes the fallback theme', () => {
  const p = project();
  const wt = tmp('video-wt-');
  assert.deepEqual(stageKitInto(p.id, wt), []);
  assert.match(fs.readFileSync(path.join(wt, 'src', 'theme.ts'), 'utf8'), /"origin": "fallback"/);
});

// The generated file must type-check against the template's own Theme type.
function typeCheck(source: string): { status: number | null; out: string } {
  const dir = tmp('video-theme-');
  fs.copyFileSync(path.join(VIDEO_TEMPLATE_DIR, 'src', 'brand.ts'), path.join(dir, 'brand.ts'));
  fs.writeFileSync(path.join(dir, 'theme.ts'), source);
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const r = spawnSync(
    process.execPath,
    [
      tsc,
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--target',
      'ES2022',
      '--module',
      'ESNext',
      '--moduleResolution',
      'bundler',
      'theme.ts',
    ],
    { cwd: dir, encoding: 'utf8' },
  );
  return { status: r.status, out: r.stdout + r.stderr };
}

test('the generated theme.ts type-checks against the template Theme type', () => {
  const full = parseThemeNotes(NOTES + '\n## Motion\n- Pace: slow\n', [
    { name: 'Inter-Regular', file: 'brand/font/Inter-Regular.ttf' },
  ]);
  for (const theme of [full, NEUTRAL_THEME]) {
    const { status, out } = typeCheck(themeSource(theme));
    assert.equal(status, 0, out);
  }
  assert.notEqual(typeCheck(themeSource(NEUTRAL_THEME).replace('fallback', 'nope')).status, 0, 'the check can fail');
});

test('a workspace is ready only with dependencies and the Remotion browser present', () => {
  const p = project();
  const dir = tmp('video-ready-');
  const repo = makeRepo(p.id, { name: 'Video workspace', path: dir, role: 'video', roleSource: 'set' });
  const ids = () => workspacesNeedingSetup().map((r: RepoRow) => r.id);

  assert.equal(workspaceReady(dir), false);
  assert.ok(ids().includes(repo.id));
  fs.mkdirSync(path.join(dir, 'node_modules', 'remotion'), { recursive: true });
  assert.ok(ids().includes(repo.id), 'dependencies alone are not enough');
  fs.mkdirSync(path.join(dir, 'node_modules', '.remotion'), { recursive: true });
  assert.equal(workspaceReady(dir), true);
  assert.ok(!ids().includes(repo.id));
});

test('nodeMeetsVideoEngine enforces the template engines (Node 22.18)', () => {
  assert.equal(nodeMeetsVideoEngine('22.18.0'), true);
  assert.equal(nodeMeetsVideoEngine('24.1.0'), true);
  assert.equal(nodeMeetsVideoEngine('22.17.9'), false);
  assert.equal(nodeMeetsVideoEngine('20.11.0'), false);
});
