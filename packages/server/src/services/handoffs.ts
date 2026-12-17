import fs from 'node:fs';
import path from 'node:path';
import { one, many } from '../db.js';
import type { ProjectRow, TaskRow } from '../db/rows.js';
import { RUNS_DIR, projectDir } from '../env.js';
import { asRecord, errorMessage, parseMarker } from '../util.js';
import { log } from '../log.js';
import { runClaude } from './claude.js';
import { runAs } from './builtinAgents.js';
import * as docs from './docs.js';
import { displayId, taskNumber } from './tasks.js';
import { getRun, getStages } from './runner/state.js';

// Handoffs (docs/autopilot-plan.md, Chunk F): when a child of an umbrella
// concludes, a short summary of what it did is appended to the umbrella's plan
// document, so the tasks that come after it read what is already done instead
// of rediscovering it. The document content holds everything - no table - so a
// person can edit it, an export carries it, and the fold budget below is the
// only thing that ever reshapes it, and only in the copy staged for a run.
//
// Layout of the document: the plan (never touched), then one `## Handoffs`
// section holding a `### Handoff: <ref> <title>` entry per child, then whatever
// a person wrote after it under their own headings.

export const HANDOFFS_HEADING = '## Handoffs';
const ENTRY_PREFIX = '### Handoff: ';
// Characters a handoff body may carry, headings included.
export const MAX_HANDOFF_CHARS = 1_500;
// The whole rendered document a child is staged with.
export const STAGING_BUDGET = 24_000;
const FOLDED_LINE_CHARS = 160;
const HANDOFF_MARKER = 'FRIDAY_HANDOFF';

const entryMarker = (taskId: number) => `<!-- handoff:${taskId} -->`;

function bound(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 4).trimEnd()} ...` : t;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

// ---------- the document text ----------

interface Sections {
  before: string; // the plan, and anything else ahead of the handoffs
  entries: string[]; // each entry whole, heading line first
  after: string; // what follows the handoffs section, from the next `## `
}

// A line-based split: the handoffs region runs from the `## Handoffs` line to
// the next `## ` heading (or the end), so a person's own sections survive.
export function splitHandoffs(text: string): Sections | null {
  const lines = text.split('\n');
  const start = lines.findIndex(l => l.trim() === HANDOFFS_HEADING);
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const entries: string[] = [];
  let current: string[] | null = null;
  for (const line of lines.slice(start + 1, end)) {
    if (line.startsWith(ENTRY_PREFIX)) {
      if (current) entries.push(current.join('\n').trimEnd());
      current = [line];
    } else if (current) current.push(line);
  }
  if (current) entries.push(current.join('\n').trimEnd());
  return { before: lines.slice(0, start).join('\n'), entries, after: lines.slice(end).join('\n') };
}

function joinSections(s: Sections): string {
  const parts = [s.before.trimEnd(), [HANDOFFS_HEADING, ...s.entries.map(e => `\n${e}`)].join('\n')];
  if (s.after.trim()) parts.push(s.after.trim());
  return `${parts.filter(Boolean).join('\n\n')}\n`;
}

// Adds an entry, or replaces the one this task wrote before (a rerun concludes
// again), leaving every other byte of the document alone.
export function withHandoff(text: string, taskId: number, entry: string): string {
  const marker = entryMarker(taskId);
  const sections = splitHandoffs(text) ?? { before: text, entries: [], after: '' };
  const at = sections.entries.findIndex(e => e.split('\n')[0].includes(marker));
  if (at >= 0) sections.entries[at] = entry;
  else sections.entries.push(entry);
  return joinSections(sections);
}

// The first sentence-ish line of an entry's body, for a folded one-liner.
function foldedLine(entry: string): string {
  const [head, ...rest] = entry.split('\n');
  const title = oneLine(head.slice(ENTRY_PREFIX.length).replace(/<!--.*?-->/g, ''));
  const body = oneLine(
    rest
      .filter(l => l.trim() && !/^\*\*.*\*\*:?$/.test(l.trim()))
      .join(' ')
      .replace(/\*\*/g, ''),
  );
  return bound(`- ${title}: ${body}`, FOLDED_LINE_CHARS);
}

// The document as a run reads it: whole when it fits the budget, else the
// oldest handoffs folded to one line each until it does. The plan (everything
// outside the handoff entries) is never folded, so a plan that alone exceeds
// the budget is still delivered whole.
export function foldForStaging(text: string, budget = STAGING_BUDGET): string {
  if (text.length <= budget) return text;
  const sections = splitHandoffs(text);
  if (!sections || !sections.entries.length) return text;
  const entries = [...sections.entries];
  for (let i = 0; i < entries.length; i++) {
    entries[i] = foldedLine(entries[i]);
    const rendered = joinSections({ ...sections, entries });
    if (rendered.length <= budget) return rendered;
  }
  return joinSections({ ...sections, entries });
}

// Rewrites the staged copies of plan documents that carry handoffs; the stored
// document stays whole. Called by the prompt builder right after staging.
export function foldStagedPlans(planDocs: docs.Doc[], dir: string): void {
  for (const doc of planDocs) {
    if (!doc.editable) continue;
    try {
      const dest = docs.stagedPath(doc, dir);
      if (!fs.existsSync(dest)) continue;
      const text = fs.readFileSync(dest, 'utf8');
      const folded = foldForStaging(text);
      if (folded !== text) fs.writeFileSync(dest, folded, 'utf8');
    } catch {
      // The unfolded copy is still a valid document; never fail a prompt over it.
    }
  }
}

// ---------- the summary ----------

function handoffPrompt(input: {
  ref: string;
  title: string;
  stages: string;
  diffStat: string;
  decisions: string;
}): string {
  return [
    "You are Friday's handoff writer. A task in a larger feature has just concluded. Write what the tasks that come after it must know, so nobody redoes or contradicts it.",
    `## Task\n${input.ref} ${input.title}`,
    `## Stage summaries\n${input.stages || '(none)'}`,
    `## Diff stat\n${input.diffStat || '(none)'}`,
    `## Decisions\n${input.decisions || '(none)'}`,
    '## Output',
    `At most ${MAX_HANDOFF_CHARS - 200} characters, under exactly these bold headings, in this order: **Changed**, **Interfaces**, **Decisions**, **For later tasks**. Use "none" under a heading with nothing to say. State facts from the material above only.`,
    `End your reply with a single line, raw JSON, no code fence: ${HANDOFF_MARKER} {"text":"..."} where text is the whole handoff as one JSON string with escaped newlines.`,
  ].join('\n\n');
}

function gather(runId: number) {
  const run = getRun(runId)!;
  const stages = getStages(run)
    .filter(s => s.summary?.trim())
    .map(s => `- ${s.title}: ${oneLine(s.summary)}`);
  const decisions = many<{ kind: string; verdict: string; answer: string | null; reasoning: string }>(
    `SELECT kind, verdict, answer, reasoning FROM decisions WHERE task_id = ? ORDER BY id LIMIT 10`,
    run.task_id,
  ).map(d => `- ${d.kind} (${d.verdict}): ${oneLine(d.answer || d.reasoning)}`);
  return { run, stages: stages.join('\n'), diffStat: (run.diff_stat ?? '').trim(), decisions: decisions.join('\n') };
}

// The entry text for a task: the agent's summary, or when it fails the stage
// summaries verbatim, so the document is never silently missing a task.
export async function summarise(runId: number, ref: string, title: string): Promise<string> {
  const g = gather(runId);
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', g.run.project_id)!;
  const fallback = () =>
    bound(
      g.stages ? `**Stage summaries**\n${g.stages}` : '**Stage summaries**\n(the run left none)',
      MAX_HANDOFF_CHARS,
    );
  try {
    const agent = runAs('handoff');
    const cwd = fs.existsSync(projectDir(project)) ? projectDir(project) : RUNS_DIR;
    const res = await runClaude({
      cwd,
      outFile: path.join(RUNS_DIR, `handoff-${runId}-${Date.now()}.jsonl`),
      prompt: handoffPrompt({ ref, title, stages: g.stages, diffStat: g.diffStat, decisions: g.decisions }),
      model: agent.model,
      effort: agent.effort,
      permissionMode: 'default',
      allowedTools: [],
      maxTurns: 1,
      timeoutMs: 90_000,
    }).promise;
    if (!res.ok) return fallback();
    const parsed = asRecord(parseMarker(res.resultText, HANDOFF_MARKER));
    const text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
    return text ? bound(text, MAX_HANDOFF_CHARS) : fallback();
  } catch {
    return fallback();
  }
}

// The document a handoff goes into: the umbrella's first editable plan
// document, or - a whiteboard breakdown has none - a plan note created for it.
function planDocFor(umbrella: TaskRow): docs.Doc {
  const existing = docs.plansForUmbrella(umbrella.id).find(d => d.editable);
  if (existing) return existing;
  const title = `${oneLine(umbrella.title).slice(0, 100)} - plan`;
  const doc = docs.createNote(umbrella.project_id, {
    title,
    content: `# ${title}\n\nHandoffs from finished tasks are appended below.\n`,
    userId: null,
    kind: 'plan',
  });
  docs.setUmbrella(doc.id, umbrella.id);
  return docs.get(doc.id)!;
}

// Called when a child concludes. Never throws: a failed handoff is logged and
// skipped, and the conclusion has already happened.
export async function recordHandoff(runId: number): Promise<void> {
  try {
    const run = getRun(runId);
    const task = run ? one<TaskRow>('SELECT * FROM tasks WHERE id = ?', run.task_id) : undefined;
    if (!run || !task?.parent_id) return;
    const umbrella = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.parent_id);
    if (!umbrella || umbrella.parent_id != null) return;
    const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', task.project_id)!;
    const ref = displayId(project.prefix, taskNumber(task.project_id, task.id));
    const title = oneLine(task.title);
    const body = await summarise(runId, ref, title);
    // Read and write with no await between, so a person's save cannot be lost.
    const doc = planDocFor(umbrella);
    const entry = `${ENTRY_PREFIX}${ref} ${title} ${entryMarker(task.id)}\n\n${body}`;
    docs.update(doc.id, { content: withHandoff(docs.readText(doc), task.id, entry) }, null);
  } catch (err) {
    log.warn(`Handoff for run ${runId} skipped: ${errorMessage(err)}`);
  }
}
