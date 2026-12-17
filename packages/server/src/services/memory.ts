import fs from 'node:fs';
import path from 'node:path';
import { MEMORY_DIR, RUNS_DIR, projectDir } from '../env.js';
import { runClaude } from './claude.js';
import { runAs } from './builtinAgents.js';
import { HttpError, parseMarker, shortDate, truncate } from '../util.js';
import { LESSON_CATEGORIES } from './learning/categories.js';
import type { LessonCategory } from './learning/categories.js';

// Three-tier memory as human-auditable markdown:
//  - project: inside the project folder, travels when the project is cloned
//  - system:  this machine's quirks
//  - global:  cross-project lessons for this Friday instance
// Each tier is a folder of markdown files, so lessons can be split by topic and a
// stage only carries what it needs. Injected into every stage prompt; the reflection
// agent appends to lessons.md; fully editable by humans in the Memory page.

export type Tier = 'project' | 'system' | 'global';
export const TIERS: Tier[] = ['project', 'system', 'global'];

export interface ProjectRef {
  dir: string;
  root_path?: string | null;
}

export interface MemoryFile {
  name: string;
  content: string;
  updated_at: string | null;
}

export const HEADERS: Record<Tier, string> = {
  project: '# Friday memory - project tier\n\nLessons specific to this project and its codebases.\n',
  system: '# Friday memory - system tier\n\nLessons specific to this machine (paths, tooling, quirks).\n',
  global: '# Friday memory - global tier\n\nUniversal engineering lessons this Friday has learned.\n',
};

// The file the reflection agent appends to, so auto-accumulation stays predictable
// next to whatever topic files a human (or the optimizer) creates.
export const LESSONS_FILE = 'lessons.md';

export function memoryDir(tier: Tier, project?: ProjectRef | null): string | null {
  if (tier === 'global') return path.join(MEMORY_DIR, 'global');
  if (tier === 'system') return path.join(MEMORY_DIR, 'system');
  if (!project) return null;
  return path.join(projectDir(project), '.friday', 'memory');
}

// Friday <= 0.2 kept exactly one markdown file per tier. The first time a tier folder
// is needed, that file becomes its lessons.md so nothing a human wrote is lost.
function legacyFile(tier: Tier, project?: ProjectRef | null): string | null {
  if (tier === 'global') return path.join(MEMORY_DIR, 'global.md');
  if (tier === 'system') return path.join(MEMORY_DIR, 'system.md');
  if (!project) return null;
  return path.join(projectDir(project), '.friday', 'memory.md');
}

export function ensureDir(tier: Tier, project?: ProjectRef | null): string | null {
  const dir = memoryDir(tier, project);
  if (!dir || fs.existsSync(dir)) return dir;
  fs.mkdirSync(dir, { recursive: true });
  const legacy = legacyFile(tier, project);
  if (legacy && fs.existsSync(legacy)) {
    try {
      fs.renameSync(legacy, path.join(dir, LESSONS_FILE));
    } catch {
      /* a lost migration must not block the tier */
    }
  }
  return dir;
}

// No dots and no separators: a memory file name can never escape its tier folder.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,58}$/;

export function normalizeName(raw: unknown): string {
  const name = (typeof raw === 'string' ? raw : '').trim().replace(/\.md$/i, '').trim();
  if (!NAME_RE.test(name)) {
    throw new HttpError(400, 'file name must be 1-59 chars: letters, digits, spaces, - or _');
  }
  return `${name}.md`;
}

// Maps a memory file's name to the category it represents, if any: a file
// named after one of the closed categories (git.md, Git.md) holds that
// category's notes; anything else, lessons.md and always.md included, is not
// a category file. Used by the compose box, the file list badge, and to find
// a category's existing file before addEntry creates a new one.
export function categoryFile(name: string): LessonCategory | null {
  const stem = name.replace(/\.md$/i, '').trim().toLowerCase();
  return (LESSON_CATEGORIES as readonly string[]).includes(stem) ? (stem as LessonCategory) : null;
}

export function readFile(dir: string, name: string): MemoryFile {
  const p = path.join(dir, name);
  try {
    return { name, content: fs.readFileSync(p, 'utf8'), updated_at: fs.statSync(p).mtime.toISOString() };
  } catch {
    return { name, content: '', updated_at: null };
  }
}

export function listFiles(tier: Tier, project?: ProjectRef | null): MemoryFile[] {
  const dir = ensureDir(tier, project);
  if (!dir) return [];
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter(n => n.toLowerCase().endsWith('.md'));
  } catch {
    return [];
  }
  // lessons.md first (it is the tier's spine), then alphabetical.
  names.sort((a, b) => (a === LESSONS_FILE ? -1 : b === LESSONS_FILE ? 1 : a.localeCompare(b)));
  return names.map(n => readFile(dir, n));
}

export function listAll(project?: ProjectRef | null): Record<Tier, MemoryFile[]> {
  return {
    project: listFiles('project', project),
    system: listFiles('system', project),
    global: listFiles('global', project),
  };
}

function seedTier(tier: Tier, project?: ProjectRef | null): void {
  const dir = ensureDir(tier, project);
  if (!dir) return;
  if (listFiles(tier, project).length === 0) fs.writeFileSync(path.join(dir, LESSONS_FILE), HEADERS[tier]);
}

export function ensureSeeds(): void {
  fs.mkdirSync(MEMORY_DIR, { recursive: true });
  seedTier('global');
  seedTier('system');
}

export function ensureProjectMemory(project: ProjectRef): void {
  seedTier('project', project);
}

// Flattened tier text for prompt injection. File names ride along so an agent can tell
// topics apart, the same way it would reading the folder itself.
export interface ReadOptions {
  exclude?: (name: string) => boolean;
}
export function readTier(tier: Tier, project?: ProjectRef | null, opts: ReadOptions = {}): string {
  const files = listFiles(tier, project).filter(f => f.content.trim() && !opts.exclude?.(f.name));
  if (files.length <= 1) return files[0]?.content.trim() ?? '';
  return files.map(f => `<!-- ${f.name} -->\n${f.content.trim()}`).join('\n\n');
}

export function readAll(project?: ProjectRef | null, opts: ReadOptions = {}): Record<Tier, string> {
  return {
    project: readTier('project', project, opts),
    system: readTier('system', project),
    global: readTier('global', project),
  };
}

export function writeFile(tier: Tier, project: ProjectRef | null, name: string, content: string): MemoryFile {
  const dir = ensureDir(tier, project);
  if (!dir) throw new HttpError(400, 'this memory tier needs a project');
  const file = normalizeName(name);
  const body = content.endsWith('\n') || !content ? content : `${content}\n`;
  fs.writeFileSync(path.join(dir, file), body);
  return readFile(dir, file);
}

export function createFile(tier: Tier, project: ProjectRef | null, name: string, content?: string): MemoryFile {
  const dir = ensureDir(tier, project);
  if (!dir) throw new HttpError(400, 'this memory tier needs a project');
  const file = normalizeName(name);
  if (fs.existsSync(path.join(dir, file))) throw new HttpError(400, `${file} already exists in this tier`);
  return writeFile(tier, project, file, content ?? `# ${file.replace(/\.md$/, '')}\n`);
}

export function renameFile(tier: Tier, project: ProjectRef | null, from: string, to: string): MemoryFile {
  const dir = ensureDir(tier, project);
  if (!dir) throw new HttpError(400, 'this memory tier needs a project');
  const src = normalizeName(from);
  const dest = normalizeName(to);
  if (src === dest) return readFile(dir, src);
  if (!fs.existsSync(path.join(dir, src))) throw new HttpError(404, `${src} not found in this tier`);
  if (fs.existsSync(path.join(dir, dest))) throw new HttpError(400, `${dest} already exists in this tier`);
  fs.renameSync(path.join(dir, src), path.join(dir, dest));
  return readFile(dir, dest);
}

export function deleteFile(tier: Tier, project: ProjectRef | null, name: string): void {
  const dir = memoryDir(tier, project);
  if (!dir) throw new HttpError(400, 'this memory tier needs a project');
  const file = normalizeName(name);
  if (!fs.existsSync(path.join(dir, file))) throw new HttpError(404, `${file} not found in this tier`);
  fs.rmSync(path.join(dir, file), { force: true });
}

export interface Lesson {
  tier: string;
  lesson: string;
}

// Appends one dated bullet to `file` in the tier's folder, seeding the file with
// `header` if it does not exist yet. The caller owns dedup: this only ever writes.
// Shared by appendLessons (always lessons.md) and addEntry in memoryEntry.ts
// (lessons.md or a category file), so the two can never drift in format.
export function appendBullet(dir: string, file: string, header: string, attribution: string, text: string): void {
  const p = path.join(dir, file);
  let current = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : header;
  if (!current.endsWith('\n')) current += '\n';
  current += `- (${shortDate()}, ${attribution}) ${text}\n`;
  fs.writeFileSync(p, current);
}

export function appendLessons(project: ProjectRef | null, taskRef: string, lessons: Lesson[]): Lesson[] {
  const applied: Lesson[] = [];
  for (const l of lessons ?? []) {
    const tier: Tier = TIERS.includes(l.tier as Tier) ? (l.tier as Tier) : 'project';
    const text = String(l.lesson ?? '')
      .trim()
      .replace(/\s+/g, ' ');
    if (!text) continue;
    const dir = ensureDir(tier, project);
    if (!dir) continue;
    // Crude dedup, but across every file in the tier, not just the one we append to.
    if (readTier(tier, project).toLowerCase().includes(text.slice(0, 80).toLowerCase())) continue;
    appendBullet(dir, LESSONS_FILE, HEADERS[tier], taskRef, text);
    applied.push({ tier, lesson: text });
  }
  return applied;
}

// ---------- manual entries ----------

// The compose box's addEntry and its Claude prompt live in memoryEntry.ts (this
// file was approaching the ~400 line limit); re-exported here so every existing
// `memoryService.addEntry` / `memory.addEntry` call site keeps working unchanged.
export { addEntry, parseEntry } from './memoryEntry.js';

// ---------- optimize ----------

// Memory grows by appending, so a tier drifts into duplicates and stale one-offs that
// cost every future stage prompt. The optimizer rereads the whole tier and rewrites it
// as a smaller set of topic files. It is per-tier because the tiers mean different
// things and must never bleed into each other.

const OPTIMIZE_MARKER = 'FRIDAY_MEMORY_FILES';
const MAX_TIER_CHARS = 60_000;
const optimizing = new Set<string>();

export interface OptimizeResult {
  files: MemoryFile[];
  before: number;
  after: number;
  cost_usd: number;
}

function optimizePrompt(tier: Tier, files: MemoryFile[]): string {
  const body = files.map(f => `--- ${f.name} ---\n${f.content.trim()}`).join('\n\n');
  return [
    `You are Friday's memory optimizer. Below is the complete "${tier}" memory tier: markdown files of lessons that are injected into every future agent prompt.`,
    'Rewrite the whole tier as a smaller, cleaner set of topic files so future agents carry less context for the same knowledge.',
    '## Rules',
    '- Keep every lesson that is still durable and useful. Merge duplicates and near-duplicates into one sharper line.',
    '- Drop one-off trivia, anything already obvious from the code, and anything superseded by a later lesson.',
    `- Group related lessons into topic files. The preferred names are Friday's fixed categories - ${LESSON_CATEGORIES.filter(c => c !== 'general').join(', ')} - one file per category that has enough lessons to earn one. Keep a lessons.md holding anything that fits none of them.`,
    '- Keep the tier heading at the top of lessons.md. Give every other file a "# Title" heading of its own.',
    '- If the tier has a file named always.md, return it completely unchanged: identical name, identical content. It is pinned into every prompt whole and is never a candidate for merging, trimming, or renaming.',
    '- Keep lessons as terse dated bullets in the existing style. Never invent lessons that are not in the input.',
    '- File names: letters, digits, spaces, - or _ only, no extension, no dots, max 59 characters.',
    '## Input',
    truncate(body, MAX_TIER_CHARS),
    '## Output',
    `End your reply with a single line, raw JSON, no code fence: ${OPTIMIZE_MARKER} {"files":[{"name":"lessons","content":"# ...\\n- ..."}]}`,
    'The files array is the complete new tier: anything you leave out is deleted, except an existing always.md, which is always kept. Each content value is one JSON string with escaped newlines.',
  ].join('\n\n');
}

export async function optimizeTier(tier: Tier, project: ProjectRef | null): Promise<OptimizeResult> {
  const dir = ensureDir(tier, project);
  if (!dir) throw new HttpError(400, 'this memory tier needs a project');
  const before = listFiles(tier, project);
  if (!before.some(f => f.content.trim())) throw new HttpError(400, 'this tier has nothing to optimize yet');

  // Keyed by folder, so two projects cannot optimize the shared global tier at once.
  if (optimizing.has(dir)) throw new HttpError(400, 'this tier is already being optimized');
  optimizing.add(dir);
  try {
    const agent = runAs('memory_optimizer');
    const res = await runClaude({
      cwd: dir,
      outFile: path.join(RUNS_DIR, `memory-optimize-${tier}-${Date.now()}.jsonl`),
      prompt: optimizePrompt(tier, before),
      model: agent.model,
      effort: agent.effort,
      permissionMode: 'default',
      allowedTools: ['Read', 'Glob', 'Grep'],
      maxTurns: 6,
      timeoutMs: 5 * 60 * 1000,
    }).promise;
    if (!res.ok) throw new HttpError(400, `optimizer failed: ${truncate(res.error ?? 'unknown failure', 300)}`);

    const parsed = parseMarker(res.resultText, OPTIMIZE_MARKER) as {
      files?: { name?: unknown; content?: unknown }[];
    } | null;
    const proposed = (parsed?.files ?? [])
      .map(f => ({
        name: typeof f?.name === 'string' ? f.name : '',
        content: typeof f?.content === 'string' ? f.content : '',
      }))
      .filter(f => f.name && f.content.trim());
    if (!proposed.length) throw new HttpError(400, 'the optimizer returned no usable files; memory is unchanged');

    // Validate every name before touching disk, so a bad name cannot leave the tier half rewritten.
    const written = proposed.map(f => ({ ...f, file: normalizeName(f.name) }));
    const keep = new Set(written.map(f => f.file));
    for (const f of written)
      fs.writeFileSync(path.join(dir, f.file), f.content.endsWith('\n') ? f.content : `${f.content}\n`);
    // The prompt asks the optimizer to always return an existing always.md unchanged;
    // if it drops it anyway, keep the file on disk rather than deleting pinned notes.
    for (const f of before)
      if (!keep.has(f.name) && f.name.toLowerCase() !== 'always.md') fs.rmSync(path.join(dir, f.name), { force: true });

    const after = listFiles(tier, project);
    return { files: after, before: before.length, after: after.length, cost_usd: res.costUsd ?? 0 };
  } finally {
    optimizing.delete(dir);
  }
}
