import * as memory from './memory.js';
import { TIERS, type Tier } from './memory.js';
import { isSyncedName } from './repoContext.js';
import { tokenize, isCategory } from './learning.js';
import type { LessonCategory } from './learning.js';

// Retrieval, not truncation: a stage prompt used to get every markdown memory
// tier cut at a flat character count, oldest content first, which meant a tier
// with any real history silently lost everything but its earliest lines. This
// module instead parses each tier into small units - a bullet, a paragraph -
// and picks the ones that best match what the prompt is actually about, under
// a budget, never splitting a unit. See docs/memory-plan.md, Phase 3.

// The same shape memory.ts's own (unexported) ProjectRef takes: enough to find
// the project's memory folder, nothing more.
export interface ProjectRef {
  dir: string;
  root_path?: string | null;
}

const DEFAULT_BUDGETS: Record<Tier, number> = { project: 2500, system: 1000, global: 1500 };
// A tier's always.md, if it has one, is pinned whole ahead of everything else,
// but even a pin cannot swallow the whole tier budget.
const PINNED_CAP_CHARS = 800;
const ALWAYS_FILE = 'always.md';

const TIER_HEADING: Record<Tier, string> = {
  project: '### Project memory',
  system: '### System memory',
  global: '### Global memory',
};

const HEADING_RE = /^#/;
const COMMENT_LINE_RE = /^<!--.*-->$/;
const BULLET_START_RE = /^(?:[-*]\s+|\d+\.\s+)/;
const CONTINUATION_INDENT_RE = /^ {2,}\S/;

// ---------- parsing ----------

/**
 * Splits one memory file's markdown into standalone units a prompt can carry
 * whole: a bullet line plus any two-space-or-more indented lines that follow
 * it, or a run of consecutive plain lines as one paragraph. Headings, HTML
 * comment lines and blank lines are structure, not content, and are dropped.
 */
export function parseUnits(content: string): string[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const units: string[] = [];
  let current: string[] = [];
  let mode: 'bullet' | 'paragraph' | null = null;

  const flush = () => {
    const text = current.join('\n').trim();
    if (text) units.push(text);
    current = [];
    mode = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || HEADING_RE.test(trimmed) || COMMENT_LINE_RE.test(trimmed)) {
      flush();
      continue;
    }
    if (BULLET_START_RE.test(trimmed)) {
      flush();
      current = [trimmed];
      mode = 'bullet';
      continue;
    }
    if (mode === 'bullet' && CONTINUATION_INDENT_RE.test(line)) {
      current.push(trimmed);
      continue;
    }
    if (mode === 'paragraph') {
      current.push(trimmed);
      continue;
    }
    flush();
    current = [trimmed];
    mode = 'paragraph';
  }
  flush();
  return units;
}

// ---------- ranking under a budget ----------

function overlap(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n;
}

/**
 * Ranks `units` by how many words they share with `text`, plus `bonuses[i]`
 * (a per-unit boost - see tierSection's category bonus - defaulting to 0 when
 * absent), and greedily fills `budget` characters, whole units only, highest
 * score first (ties keep the unit's original position). A unit that would not
 * fit is skipped rather than stopping the pass, so a smaller, lower-scoring
 * unit later on still gets its chance. Nothing is ever cut mid-unit. Returned
 * in original relative order.
 */
export function selectUnits(units: string[], text: string, budget: number, bonuses: number[] = []): string[] {
  if (budget <= 0 || !units.length) return [];
  const textTokens = tokenize(text);
  const scored = units.map((u, i) => ({ u, i, score: overlap(tokenize(u), textTokens) + (bonuses[i] ?? 0) }));
  scored.sort((a, b) => b.score - a.score || a.i - b.i);

  const chosen: { u: string; i: number }[] = [];
  let used = 0;
  for (const item of scored) {
    const addLen = item.u.length + (chosen.length ? 1 : 0);
    if (used + addLen > budget) continue;
    chosen.push(item);
    used += addLen;
  }
  return chosen.sort((a, b) => a.i - b.i).map(c => c.u);
}

function selectPinned(content: string, cap: number): string[] {
  const pinned: string[] = [];
  let used = 0;
  for (const u of parseUnits(content)) {
    const addLen = u.length + (pinned.length ? 1 : 0);
    if (used + addLen > cap) break;
    pinned.push(u);
    used += addLen;
  }
  return pinned;
}

// ---------- one tier ----------

// A unit from a file named after a category the stage wants (`git.md` for a
// stage wanting `git`) is worth 3 points of overlap on its own - see
// docs/memory-categories-plan.md, "Notes". The file's base name, lower-cased
// and stripped of ".md", must itself be one of the closed categories: an
// unrelated file name (`lessons.md`, `notes.md`) never gets the bonus even
// when it happens to share a wanted word.
const CATEGORY_FILE_BONUS = 3;

function fileCategoryBonus(fileName: string, categories: LessonCategory[] | undefined): number {
  if (!categories?.length) return 0;
  const base = fileName.replace(/\.md$/i, '').toLowerCase();
  return isCategory(base) && (categories as string[]).includes(base) ? CATEGORY_FILE_BONUS : 0;
}

function tierSection(
  tier: Tier,
  project: ProjectRef | null,
  ctx: { text: string; categories?: LessonCategory[] },
  budget: number,
): string {
  const files = memory.listFiles(tier, project).filter(f => !isSyncedName(f.name));
  const alwaysFile = files.find(f => f.name.toLowerCase() === ALWAYS_FILE);
  const otherFiles = files.filter(f => f !== alwaysFile);

  const pinned = alwaysFile ? selectPinned(alwaysFile.content, Math.min(PINNED_CAP_CHARS, budget)) : [];
  const regularEntries = otherFiles.flatMap(f => {
    const bonus = fileCategoryBonus(f.name, ctx.categories);
    return parseUnits(f.content).map(text => ({ text, bonus }));
  });
  const regularUnits = regularEntries.map(e => e.text);
  if (!pinned.length && !regularUnits.length) return '';

  const fitsWhole = [...pinned, ...regularUnits].join('\n').length <= budget;
  const chosenRegular = fitsWhole
    ? regularUnits
    : selectUnits(
        regularUnits,
        ctx.text,
        Math.max(0, budget - pinned.join('\n').length),
        regularEntries.map(e => e.bonus),
      );

  const chosen = [...pinned, ...chosenRegular];
  return chosen.length ? `${TIER_HEADING[tier]}\n${chosen.join('\n')}` : '';
}

// ---------- entry point ----------

/**
 * The memory block a prompt carries: the notes each tier holds that best match
 * `ctx.text` (a task's title, description and labels for a run; a message for
 * chat and whiteboard), under a per-tier character budget. `always.md` in a
 * tier is pinned ahead of everything else in that tier, whole. Files synced
 * from a repository's own Claude setup are never memory to select from here;
 * `runner/prompts.ts` gives them their own, differently-scoped block.
 */
export function promptBlock(
  project: ProjectRef | null,
  ctx: { text: string; categories?: LessonCategory[] },
  budgets: Partial<Record<Tier, number>> = {},
): string {
  const sections = TIERS.map(tier => tierSection(tier, project, ctx, budgets[tier] ?? DEFAULT_BUDGETS[tier])).filter(
    Boolean,
  );
  return sections.length ? `## Memory (your team's notes and standing rules)\n${sections.join('\n\n')}` : '';
}
