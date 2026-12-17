import path from 'node:path';
import { RUNS_DIR } from '../env.js';
import { runClaude } from './claude.js';
import { runAs } from './builtinAgents.js';
import { HttpError, parseMarker, truncate } from '../util.js';
import { isCategory } from './learning/categories.js';
import type { LessonCategory } from './learning/categories.js';
import {
  appendBullet,
  categoryFile,
  ensureDir,
  HEADERS,
  LESSONS_FILE,
  listFiles,
  readFile,
  readTier,
} from './memory.js';
import type { MemoryFile, ProjectRef, Tier } from './memory.js';

// The Memory page's compose box: a human types a rough note, optionally picks a
// category, and it lands in that category's file (or lessons.md without one) in
// the exact dated format appendLessons already writes, so a future agent run
// cannot tell it apart from one the reflection agent appended. Split out of
// memory.ts, which was approaching the ~400 line limit; re-exported from there
// so `memoryService.addEntry` / `memory.addEntry` keep working unchanged.

const ENTRY_MARKER = 'FRIDAY_MEMORY_ENTRY';
const MAX_ENTRY_CHARS = 2_000;

function entryPrompt(tier: Tier, raw: string, category: LessonCategory | null): string {
  return [
    `You are Friday's memory editor. A human is adding a lesson by hand to the "${tier}" memory tier, the same file the reflection agent appends to after every run.`,
    category
      ? `This note is being filed under the "${category}" category, so keep the rewritten line on that topic.`
      : '',
    'Rewrite their note into one terse, well-formed lesson line in the existing style.',
    '## Rules',
    '- Keep their meaning exactly. Fix grammar and tighten wording; never add a claim they did not make.',
    '- Plain prose, no markdown, no leading dash or bullet, no line breaks.',
    '- Do not add a date or attribution; those are added automatically.',
    '## Their note',
    raw,
    '## Output',
    `End your reply with a single line, raw JSON, no code fence: ${ENTRY_MARKER} {"lesson":"..."}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

// Exported so it is reachable from tests without running Claude.
export function parseEntry(text: string | undefined): string {
  const parsed = parseMarker(text, ENTRY_MARKER) as { lesson?: unknown } | null;
  return (typeof parsed?.lesson === 'string' ? parsed.lesson : '').trim();
}

function categoryHeading(category: LessonCategory): string {
  return `# ${category.charAt(0).toUpperCase()}${category.slice(1)}\n`;
}

// The file a category's entry lands in: an existing file for that category wins
// over the name addEntry would otherwise create, so a tier never ends up with
// both "git.md" and a second, differently-created file for the same category.
function targetFile(
  tier: Tier,
  project: ProjectRef | null,
  category: LessonCategory | null,
): { file: string; header: string } {
  if (!category) return { file: LESSONS_FILE, header: HEADERS[tier] };
  const existing = listFiles(tier, project).find(f => categoryFile(f.name) === category);
  return { file: existing?.name ?? `${category}.md`, header: categoryHeading(category) };
}

export async function addEntry(
  tier: Tier,
  project: ProjectRef | null,
  rawText: unknown,
  attribution: string,
  category?: LessonCategory | null,
): Promise<MemoryFile> {
  const raw = truncate((typeof rawText === 'string' ? rawText : '').trim(), MAX_ENTRY_CHARS);
  if (!raw) throw new HttpError(400, 'write something first');
  if (category != null && !isCategory(category)) throw new HttpError(400, 'unknown memory category');
  const dir = ensureDir(tier, project);
  if (!dir) throw new HttpError(400, 'this memory tier needs a project');

  const agent = runAs('memory_entry');
  const res = await runClaude({
    cwd: dir,
    outFile: path.join(RUNS_DIR, `memory-entry-${tier}-${Date.now()}.jsonl`),
    prompt: entryPrompt(tier, raw, category ?? null),
    model: agent.model,
    effort: agent.effort,
    permissionMode: 'default',
    allowedTools: [],
    maxTurns: 1,
    timeoutMs: 90_000,
  }).promise;
  if (!res.ok) throw new HttpError(400, `refining that note failed: ${truncate(res.error ?? 'unknown failure', 300)}`);

  const lesson = parseEntry(res.resultText) || raw.replace(/\s+/g, ' ');
  const { file, header } = targetFile(tier, project, category ?? null);
  // Dedup across the whole tier, same as the reflection agent's appendLessons.
  if (readTier(tier, project).toLowerCase().includes(lesson.slice(0, 80).toLowerCase()))
    throw new HttpError(400, 'that lesson is already in memory');

  appendBullet(dir, file, header, attribution, lesson);
  return readFile(dir, file);
}
