import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Repo root is two levels up from packages/server/src.
export const ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
export const DATA_DIR = process.env.FRIDAY_DATA_DIR || path.join(ROOT, 'data');
export const DB_FILE = process.env.FRIDAY_DB_FILE || path.join(DATA_DIR, 'friday.db');
export const LEGACY_STATE = path.join(DATA_DIR, 'state.json');
export const RUNS_DIR = path.join(DATA_DIR, 'runs');
export const WORKTREES_DIR = path.join(DATA_DIR, 'worktrees');
export const CHATS_DIR = path.join(DATA_DIR, 'chats');
export const PLANS_DIR = path.join(DATA_DIR, 'plans');
// A staged import: the raw bytes of an uploaded bundle, kept just long enough for
// a preview and a confirm to both refer to it by token. See
// services/portability/staging.ts.
export const IMPORTS_DIR = path.join(DATA_DIR, 'imports');
export const MEMORY_DIR = process.env.FRIDAY_MEMORY_DIR || path.join(ROOT, 'memory');
export const PROJECTS_DIR = process.env.FRIDAY_PROJECTS_DIR || path.join(ROOT, 'projects');
export const SEED_WORKFLOWS_DIR = path.resolve(fileURLToPath(new URL('../seed-workflows', import.meta.url)));
export const VIDEO_TEMPLATE_DIR = path.resolve(fileURLToPath(new URL('../video-template', import.meta.url)));
export const WEB_DIST = process.env.FRIDAY_WEB_DIST || path.join(ROOT, 'packages', 'web', 'dist');
// Set by the desktop app: updates come through it, not through git in ROOT.
export const DESKTOP = process.env.FRIDAY_DESKTOP === '1';

export const PORT = Number(process.env.FRIDAY_PORT || 4520);
export const HOST = process.env.FRIDAY_HOST || '';

// `import pkg from '../package.json'` would breach the build tsconfig's rootDir
// (src), so the version is read from disk instead, relative to this file's own
// location: '../package.json' lands on packages/server/package.json whether
// this module is running from src/ (tsx) or dist/ (tsc), since both sit at the
// same depth under packages/server. Any failure (missing file, bad JSON) falls
// back to a placeholder rather than taking the server down over a version string.
function readServerVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkg: unknown = JSON.parse(fs.readFileSync(path.join(here, '../package.json'), 'utf8'));
    const version = pkg !== null && typeof pkg === 'object' ? (pkg as Record<string, unknown>).version : undefined;
    return typeof version === 'string' ? version : 'unknown';
  } catch {
    return 'unknown';
  }
}
export const SERVER_VERSION = readServerVersion();

// Where a project's files live: the folder chosen when it was created, or - for
// projects made before that option existed - the default slot under PROJECTS_DIR.
export function projectDir(project: { dir: string; root_path?: string | null }): string {
  return project.root_path ? path.resolve(project.root_path) : path.join(PROJECTS_DIR, project.dir);
}

export function ensureDirs(): void {
  for (const d of [DATA_DIR, RUNS_DIR, WORKTREES_DIR, CHATS_DIR, PLANS_DIR, MEMORY_DIR, PROJECTS_DIR, IMPORTS_DIR]) {
    fs.mkdirSync(d, { recursive: true });
  }
}
