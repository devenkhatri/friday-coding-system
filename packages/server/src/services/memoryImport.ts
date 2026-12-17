import fs from 'node:fs';
import path from 'node:path';
import { many, update } from '../db.js';
import type { ProjectRow } from '../db/rows.js';
import { memoryDir, LESSONS_FILE, type Tier } from './memory.js';
import { upsertLesson, findSimilar, tokenize } from './learning.js';
import { nowIso, shortDate, errorMessage } from '../util.js';
import { log } from '../log.js';

// Imports the dated bullets a lessons.md tier accumulated before reflection
// started writing structured lessons directly (docs/memory-plan.md, "Phase 2 -
// Import the existing markdown lessons"). Every line shaped
// `- (date, task #N) text` becomes a row in the lessons table, the same shape
// the post-mortem and reflection agents write, so it is ranked, reinforced and
// retired the same way everything else there is. A bullet a human wrote by
// hand - attributed to a name rather than a task - is left exactly where it
// is, along with every heading and blank line.
//
// Runs once at boot (importAll, called from index.ts) and once more whenever a
// project bundle's memory files land on disk (portability.ts), since an
// imported bundle can carry the same kind of dated bullets from another
// instance.

const TASK_BULLET_RE = /^- \((\d{4}-\d{2}-\d{2}), task #(\d+)\) (.+)$/;
// The same dated shape but not attributed to a task: a human wrote this one,
// so it is counted as kept rather than imported.
const DATED_BULLET_RE = /^- \(\d{4}-\d{2}-\d{2}, [^)]+\) .+$/;

const DEFAULT_SITUATION: Record<Tier, string> = {
  project: 'working in this codebase',
  system: 'working on this machine',
  global: 'any task',
};

const LEAD_WORDS_RE = /^(when|before|after|if|on|during)\b/i;

const STOP_WORDS = new Set([
  'the',
  'this',
  'that',
  'when',
  'with',
  'from',
  'into',
  'should',
  'must',
  'never',
  'always',
  'than',
  'then',
  'they',
  'them',
  'their',
  'have',
  'been',
  'were',
  'will',
  'which',
  'while',
  'where',
  'does',
  'each',
  'only',
  'also',
  'more',
  'most',
  'some',
  'such',
  'over',
  'under',
  'after',
  'before',
  'because',
  'about',
  'these',
  'those',
  'other',
]);

function stripWhen(s: string): string {
  return s.replace(/^when\s+/i, '').trim();
}

// Whole words only: cutting mid-word would leave a situation reading like
// "...runni" in a prompt.
function capSituation(s: string): string {
  if (s.length <= 200) return s;
  const cut = s.slice(0, 200);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim();
}

// A bullet that opens with a bare verb is already a rule ("Extract shared
// helpers before..."); splitting it would put the instruction in the situation
// and its justification in the rule. The list is the imperatives the
// reflection agent actually used, not English.
const IMPERATIVE_RE = new RegExp(
  '^(' +
    [
      'add|always|apply|audit|avoid|budget|capture|check|distinguish|do|document|ensure|expose|extract|follow',
      'guard|handle|implement|include|inject|keep|make|match|never|parse|pass|prefer|preserve|prevent|record',
      'reject|reuse|route|run|scope|separate|test|treat|use|validate|verify|write',
    ].join('|') +
    ')\\b',
  'i',
);

// The first ". " or ": " that ends a clause: not one inside parentheses, and
// not the dot of an abbreviation ("e.g. ", "vs. ").
const ABBREVIATION_RE = /\b(e\.g|i\.e|vs|etc|cf)$/i;
function firstSeparator(text: string): number | null {
  let depth = 0;
  for (let i = 0; i < text.length - 1; i++) {
    const c = text[i];
    if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (c === '.' || c === ':') && text[i + 1] === ' ') {
      if (c === '.' && ABBREVIATION_RE.test(text.slice(0, i))) continue;
      return i;
    }
  }
  return null;
}

// The bullet's free text becomes "When <situation>: <rule>" once it is a
// structured lesson, so a heuristic split gives it that shape instead of a
// generic situation for every imported line.
export function splitLesson(tier: Tier, rawText: string): { situation: string; rule: string } {
  const text = rawText.trim();
  const fallback = { situation: DEFAULT_SITUATION[tier], rule: text };
  if (!LEAD_WORDS_RE.test(text) && IMPERATIVE_RE.test(text)) return fallback;

  const sepIdx = firstSeparator(text);
  if (sepIdx !== null) {
    const situation = capSituation(stripWhen(text.slice(0, sepIdx).trim()));
    const rule = text.slice(sepIdx + 2).trim();
    if (situation && rule) return { situation, rule };
  } else if (LEAD_WORDS_RE.test(text) && text.includes(',')) {
    const commaIdx = text.indexOf(',');
    const situation = capSituation(stripWhen(text.slice(0, commaIdx).trim()));
    const rule = text.slice(commaIdx + 1).trim();
    if (situation && rule) return { situation, rule };
  }
  return fallback;
}

// Up to 8 content words, in the order they first appear in the text.
// tokenize() builds its Set by iterating the text left to right, so the Set's
// own iteration order already is first-appearance order.
export function extractKeywords(text: string): string[] {
  const out: string[] = [];
  for (const w of tokenize(text)) {
    if (w.length <= 3 || STOP_WORDS.has(w)) continue;
    out.push(w);
    if (out.length >= 8) break;
  }
  return out;
}

function collapseBlankRuns(lines: string[]): string[] {
  const out: string[] = [];
  let blank = false;
  for (const line of lines) {
    const isBlank = line.trim() === '';
    if (isBlank && blank) continue;
    out.push(line);
    blank = isBlank;
  }
  return out;
}

// lessons.md.bak-<date>, then -2, -3, ... so a second import on the same day
// (or a bundle import right after boot) never clobbers an earlier backup.
function backupPath(dir: string): string {
  const date = shortDate();
  let name = `${LESSONS_FILE}.bak-${date}`;
  let n = 2;
  while (fs.existsSync(path.join(dir, name))) {
    name = `${LESSONS_FILE}.bak-${date}-${n}`;
    n++;
  }
  return path.join(dir, name);
}

export interface ImportStats {
  imported: number;
  folded: number;
  kept: number;
}

export function importTier(tier: Tier, project: ProjectRow | null): ImportStats {
  const stats: ImportStats = { imported: 0, folded: 0, kept: 0 };
  const dir = memoryDir(tier, project);
  if (!dir || !fs.existsSync(dir)) return stats;
  const file = path.join(dir, LESSONS_FILE);
  if (!fs.existsSync(file)) return stats;

  const original = fs.readFileSync(file, 'utf8');
  const lines = original.replace(/\r\n/g, '\n').split('\n');
  const owner = tier === 'project' ? (project?.id ?? null) : null;
  const keptLines: string[] = [];
  let matched = 0;

  for (const line of lines) {
    const m = TASK_BULLET_RE.exec(line);
    if (!m) {
      keptLines.push(line);
      if (DATED_BULLET_RE.test(line)) stats.kept++;
      continue;
    }
    matched++;
    const [, date, , rawText] = m;
    const text = rawText.trim();
    const { situation, rule } = splitLesson(tier, text);
    const keywords = extractKeywords(text);

    const dup = findSimilar(owner, tier, text);
    if (dup) {
      update('lessons', dup.id, { times_seen: dup.times_seen + 1, updated_at: nowIso() });
      stats.folded++;
      continue;
    }
    // No category is given here, so upsertLesson runs it through classify()
    // itself (docs/memory-categories-plan.md, Phase 1).
    const lesson = upsertLesson(owner, {
      tier,
      situation,
      rule,
      scope: { keywords },
      confidence: 0.5,
      provenance: 'reflection',
      fingerprint: null,
      evidence: [],
    });
    const createdAt = `${date}T00:00:00.000Z`;
    update('lessons', lesson.id, { created_at: createdAt, updated_at: createdAt });
    stats.imported++;
  }

  // Nothing to fold back: the file is untouched, so no backup is made either.
  if (!matched) return stats;

  fs.copyFileSync(file, backupPath(dir));
  const content = collapseBlankRuns(keptLines).join('\n');
  fs.writeFileSync(file, content.endsWith('\n') ? content : `${content}\n`);
  return stats;
}

export interface ImportAllStats {
  tiers: number;
  imported: number;
  folded: number;
}

// global, system, and every project's tier - one unreadable folder must never
// stop the rest, or the server itself, from booting.
export function importAll(): ImportAllStats {
  const jobs: (() => ImportStats)[] = [
    () => importTier('global', null),
    () => importTier('system', null),
    ...many<ProjectRow>('SELECT * FROM projects').map(p => () => importTier('project', p)),
  ];

  let imported = 0;
  let folded = 0;
  for (const job of jobs) {
    try {
      const res = job();
      imported += res.imported;
      folded += res.folded;
    } catch (err) {
      log.warn(`memory import: a tier could not be imported: ${errorMessage(err)}`);
    }
  }
  if (imported + folded > 0) {
    log.info(`memory import: ${imported} lesson(s) imported, ${folded} folded into existing lessons.`);
  }
  return { tiers: jobs.length, imported, folded };
}
