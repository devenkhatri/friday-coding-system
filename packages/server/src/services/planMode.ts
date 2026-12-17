import fs from 'node:fs';
import path from 'node:path';
import { one, many, insert, update, run, parseJson } from '../db.js';
import type { PlanMessageRow, PlanSessionRow, ProjectRow, RepoRow, WorkflowRow } from '../db/rows.js';
import * as memorySelect from './memorySelect.js';
import * as attachments from './attachments.js';
import * as docs from './docs.js';
import { runClaude, pidAlive, type ClaudeResult } from './claude.js';
import * as liveSession from './liveSession.js';
import * as mcpService from './mcp.js';
import { isKnownModel } from './models.js';
import { READONLY_TOOLS } from '../workflow-schema.js';
import { bus, emitState } from '../sse.js';
import { PLANS_DIR, projectDir } from '../env.js';
import { clipAtWord, nowIso, truncate, redactSecrets, parseMarker, errorMessage, HttpError } from '../util.js';
import { log } from '../log.js';
import { type PlanQuestion, QUESTIONS_MARKER, MIN_OPTIONS, MAX_OPTIONS, parseQuestions } from './planQuestions.js';
import type { PlanSession, PlanSessionDetail, PlanMessage } from '@friday/shared';
// Aliased: this module already has its own EffortLevel/EFFORT_LEVELS, the
// reasoning-effort ladder a plan session's turns run at, which is a different
// axis from a task's effort level (light/standard/deep - how much thinking
// the ticket itself is worth). Never the same value, never interchangeable.
import { EFFORT_LEVELS as TASK_EFFORT_LEVELS, type EffortLevel as TaskEffortLevel } from '@friday/shared';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

// Whiteboard: the deliberate step before an idea becomes tickets. Structurally it
// is a Chat session (same project folder, same --resume continuity, same live turn
// events), but the agent's job is different: it takes a rough idea, thinks it
// through against the repos, comes back with the plan and the decisions already
// made, and asks the human only what it genuinely cannot decide - each question
// with a recommended answer, so the common case is one click.
//
// Whiteboard-specific things layered on top of that Chat skeleton:
//   - model and reasoning effort are two independent dials on a session (the model
//     registry shared with Chat, and a fixed effort ladder that also owns how hard
//     and how long the agent is told to push);
//   - an auto-generated title: the human starts from one free-text description, and
//     the agent names the session itself on its first reply;
//   - suggested answers: every reply carries a machine-readable list of the questions
//     it asked with a handful of plausible answers each, so the panel can offer them
//     as options (plus a free-text field) instead of making the teammate type out
//     every position;
//   - plan files: a small set of named markdown documents the agent revises in place
//     across turns - the durable output of the session, reviewed like a task spec;
//   - "break down into tasks", which resumes the very same session so the agent
//     already holds every decision, and proposes board tickets back to the human.
//     Like "Improve with AI", it only ever proposes: nothing lands on the board
//     until the human confirms.

type SessionRow = PlanSessionRow;

export interface ProposedTask {
  title: string;
  description: string;
  priority: string;
  // Which repo this ticket changes, and how it should be run. A plan usually
  // spans several repos, and a run works in exactly one, so the breakdown decides
  // this rather than dropping every ticket on the project default.
  repo_id: number | null;
  workflow_id: number | null;
  // Repo-relative files or directories this ticket will change, as the agent named
  // them. Lets tickets that cannot avoid overlapping still be ordered instead of
  // conflicting - see the derived overlap edges in breakdown() below.
  touches: string[];
  // 0-based indices into this same tasks[] array, earlier entries only, that must
  // land (reach 'done') before this one starts. Combines the model's own stated
  // sequencing with derived edges added after parsing for overlapping same-repo
  // tickets. Empty when a ticket has no prerequisite among its siblings.
  depends_on: number[];
  // The subset of depends_on above that came from the overlap pass rather than
  // the model itself - lets the batch route (routes/tasks.ts) record why each
  // task_deps edge exists instead of collapsing every edge to the same reason.
  overlap_depends_on: number[];
  // docs/workflow-simplification-plan.md, Phase 4: how much thinking this
  // ticket is worth, and the one line the breakdown gave for it. Absent or
  // junk from the model reads as standard with an empty reason - see the
  // parsing loop in runBreakdown() below.
  effort_level: TaskEffortLevel;
  effort_reason: string;
}

export interface BreakdownResult {
  tasks: ProposedTask[];
  cost_usd: number;
}

// A named markdown document the agent maintains across turns - the plan as it
// stands, not the chat log that produced it.
export interface PlanFile {
  id: number;
  name: string;
  content: string;
  updated_at: string;
}

// The reasoning-effort ladder: how deep the agent thinks on a turn. Effort buys
// rigor (more of the repo read, more failure modes considered, decisions checked
// against the code), never more questions for the human: the question cap goes
// UP only slightly with effort, because a deeper think should settle more on its
// own. The model is a separate, independent choice (the same registry Chat uses),
// so a level here only ever owns the CLI effort flag, the turn budget and the
// guidance text - never a model.
export interface EffortLevel {
  value: string;
  label: string;
  maxTurns: number;
  maxQuestions: number;
  guidance: string;
}

export const EFFORT_LEVELS: EffortLevel[] = [
  {
    value: 'low',
    label: 'Low',
    maxTurns: 20,
    maxQuestions: 1,
    guidance:
      'Quick and cheap. Skim the repos, decide everything yourself with sensible defaults, and ask at most one question - only if the plan cannot be written without it. A simple idea should be ready to break down after one reply.',
  },
  {
    value: 'medium',
    label: 'Medium',
    maxTurns: 40,
    maxQuestions: 2,
    guidance:
      "Read the parts of the repos the idea touches before deciding. Decide the technical questions yourself; ask at most two questions, and only about things that are the teammate's call (scope, priorities, user-facing behaviour with no clear winner).",
  },
  {
    value: 'high',
    label: 'High',
    maxTurns: 80,
    maxQuestions: 3,
    guidance:
      'Think hard before replying: read the code paths involved, and check every decision you make against what is actually there. Consider failure modes, migration, rollback and what is expensive to reverse, and settle them in the plan yourself. Ask at most three questions, each one a real fork only the teammate can choose.',
  },
  {
    value: 'xhigh',
    label: 'Extra high',
    maxTurns: 100,
    maxQuestions: 3,
    guidance:
      'This idea is expensive, hard to reverse, or both. Go deeper than High: trace the real code paths, verify assumptions against the repos, and write the plan to the level an agent can execute without guessing. Still at most three questions; a deeper think should leave fewer forks, not more.',
  },
  {
    value: 'max',
    label: 'Max',
    maxTurns: 120,
    maxQuestions: 4,
    guidance:
      "Maximum effort on every reply: exhaustive reading of what the idea touches, every failure mode considered and settled in the plan, every decision justified against the code. At most four questions, and only forks that truly need the teammate's judgement.",
  },
];

export const DEFAULT_MODEL = 'sonnet';
export const DEFAULT_EFFORT = 'medium';

const effortOf = (value: string): EffortLevel => EFFORT_LEVELS.find(l => l.value === value) ?? EFFORT_LEVELS[1];

const DEFAULT_NAME = 'New whiteboard';

const BREAKDOWN_MARKER = 'FRIDAY_PLAN_TASKS';
const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
// Task #79: was 12, and a stated maximum reads as a target - the model split one
// feature by layer (schema, route, UI, tests) up to it, and every resulting ticket
// edited the same files. Lower cap plus the cohesion rule in breakdownPrompt() below.
const MAX_PROPOSED_TASKS = 6;
const MAX_TITLE_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 20_000;
const MAX_TOUCHES_PER_TASK = 20;
const MAX_EFFORT_REASON_CHARS = 300;

// The title marker only ever matters on the very first turn: once a blueprint has a
// name, nothing asks for it again.
const TITLE_MARKER = 'FRIDAY_PLAN_TITLE';
const MAX_GENERATED_TITLE_CHARS = 60;

// Plan files: the durable, reviewable surface. A name is a topic ("Overview",
// "Risks", "Open questions"), reused across turns to revise that document in place.
const FILES_MARKER = 'FRIDAY_PLAN_FILES';
const MAX_FILES = 8;
const MAX_FILE_NAME_CHARS = 60;
const MAX_FILE_CONTENT_CHARS = 20_000;

const PUBLIC_COLS = 'id, project_id, name, model, effort, status, cost_usd, created_at, updated_at';
const activePlans = new Map<
  number,
  { cancel: (() => void) | null; endInput: (() => void) | null; canceled: boolean }
>();

// Shown whenever a message can no longer reach the turn it would have joined: a
// reattached-after-restart tail has no stdin left to write to, and a breakdown turn
// never accepts one in the first place. Not literally true of every case ("survived a
// server restart" doesn't describe a breakdown), but it is the dominant case and the
// experience is identical either way - wait for it, or cancel it.
const NOT_LIVE_REFUSAL =
  'the reply survived a server restart and can no longer be interrupted, so wait for it or cancel it';

const getSession = (id: number): SessionRow | null => one<SessionRow>('SELECT * FROM plan_sessions WHERE id = ?', id);

// What a route hands createSession/updateSession after its own zod schema has
// settled that each field, if sent, is a string; whether it is a *known* model
// or effort level is this module's own call (see below).
export interface PlanSessionSettingsInput {
  name?: string;
  model?: string;
  effort?: string;
}

// The list endpoint never reports whether a session is live: that is only
// meaningful once liveSession has been asked about a specific one, which
// getSessionDetail/publicSession below do and this cheaper listing does not.
export function listSessions(projectId: number): Omit<PlanSession, 'live'>[] {
  return many<Omit<PlanSession, 'live'>>(
    `SELECT ${PUBLIC_COLS} FROM plan_sessions WHERE project_id = ? ORDER BY updated_at DESC`,
    projectId,
  );
}

export function getSessionOrThrow(id: number): SessionRow {
  const s = getSession(id);
  if (!s) throw new HttpError(404, 'plan session not found');
  return s;
}

function publicSession(s: SessionRow): PlanSession {
  return {
    id: s.id,
    project_id: s.project_id,
    name: s.name,
    model: s.model,
    effort: s.effort,
    status: s.status as PlanSession['status'],
    cost_usd: s.cost_usd,
    created_at: s.created_at,
    updated_at: s.updated_at,
    // Whether a message typed right now would reach the running turn instead of being
    // refused: true only while a turn is both 'running' and holds a steerable live
    // handle - never true for a reattached-after-restart tail or a breakdown turn.
    live: s.status === 'running' && liveSession.isLive('plan', s.id, 'main'),
  };
}

export function createSession(projectId: number, userId: number, body: PlanSessionSettingsInput): PlanSession {
  if (!one('SELECT id FROM projects WHERE id = ?', projectId)) throw new HttpError(404, 'project not found');
  const model = body.model !== undefined && isKnownModel(body.model) ? body.model : DEFAULT_MODEL;
  const effort =
    body.effort !== undefined && EFFORT_LEVELS.some(l => l.value === body.effort) ? body.effort : DEFAULT_EFFORT;
  const now = nowIso();
  const id = insert('plan_sessions', {
    project_id: projectId,
    name: DEFAULT_NAME,
    model,
    effort,
    claude_session_id: null,
    status: 'idle',
    cost_usd: 0,
    created_by: userId,
    created_at: now,
    updated_at: now,
  });
  emitState({ project_id: projectId });
  return publicSession(getSession(id)!);
}

export function getSessionDetail(id: number): PlanSessionDetail {
  const s = getSessionOrThrow(id);
  return { session: publicSession(s), messages: getMessages(id), files: listFiles(id) };
}

export function getMessages(sessionId: number): PlanMessage[] {
  return many<Pick<PlanMessageRow, 'id' | 'role' | 'content' | 'questions' | 'ready' | 'injected' | 'created_at'>>(
    'SELECT id, role, content, questions, ready, injected, created_at FROM plan_messages WHERE session_id = ? ORDER BY id',
    sessionId,
  ).map(m => ({
    id: m.id,
    role: m.role as PlanMessage['role'],
    content: m.content,
    created_at: m.created_at,
    questions: parseJson<PlanQuestion[]>(m.questions, []),
    ready: !!m.ready,
    injected: !!m.injected,
  }));
}

export function listFiles(sessionId: number): PlanFile[] {
  return many<PlanFile>(
    'SELECT id, name, content, updated_at FROM plan_files WHERE session_id = ? ORDER BY id',
    sessionId,
  );
}

export function updateSession(id: number, body: PlanSessionSettingsInput): void {
  const s = getSessionOrThrow(id);
  if (s.status === 'running') throw new HttpError(400, 'cannot change settings while a reply is in progress');
  const patch: Record<string, unknown> = {};
  if (body.name !== undefined) {
    const n = body.name.trim().slice(0, 60);
    if (!n) throw new HttpError(400, 'name is required');
    patch.name = n;
  }
  if (body.model !== undefined) {
    if (!isKnownModel(body.model)) throw new HttpError(400, 'unknown model');
    patch.model = body.model;
  }
  if (body.effort !== undefined) {
    if (!EFFORT_LEVELS.some(l => l.value === body.effort)) throw new HttpError(400, 'unknown effort level');
    patch.effort = body.effort;
  }
  if (!Object.keys(patch).length) return;
  patch.updated_at = nowIso();
  update('plan_sessions', id, patch);
  emitState({ project_id: s.project_id });
}

export function deleteSession(id: number): void {
  const s = getSessionOrThrow(id);
  if (s.status === 'running') {
    const entry = activePlans.get(id);
    if (entry) {
      entry.canceled = true;
      entry.cancel?.();
    }
    activePlans.delete(id);
  }
  run('DELETE FROM plan_sessions WHERE id = ?', id);
  try {
    fs.rmSync(path.join(PLANS_DIR, `plan-${id}.jsonl`), { force: true });
  } catch {
    /* best effort */
  }
  emitState({ project_id: s.project_id });
}

// ---------- transcript events (tool activity while a turn is running) ----------

function emitPlanEvent(session: { id: number; project_id: number }, event: Record<string, unknown>): void {
  // Same redaction rule as run and chat transcripts: secrets never reach disk or a browser.
  const json = redactSecrets(JSON.stringify({ ts: nowIso(), ...event }));
  try {
    fs.appendFileSync(path.join(PLANS_DIR, `plan-${session.id}.jsonl`), json + '\n');
  } catch {
    /* transcript loss must not kill the turn */
  }
  bus.emit('plan_event', {
    session_id: session.id,
    project_id: session.project_id,
    event: JSON.parse(json) as Record<string, unknown>,
  });
}

export function readEvents(sessionId: number): Record<string, unknown>[] {
  const f = path.join(PLANS_DIR, `plan-${sessionId}.jsonl`);
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(l => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((e): e is Record<string, unknown> => e !== null);
}

// ---------- prompts ----------

function buildFirstPrompt(
  project: ProjectRow,
  cwd: string,
  repos: Pick<RepoRow, 'name' | 'path'>[],
  effort: EffortLevel,
  text: string,
): string {
  const repoList = repos.length
    ? repos.map(r => `- ${r.name}: ${r.path}`).join('\n')
    : '- (no repos registered in this project yet)';
  return [
    `You are Friday's whiteboard partner, working with a teammate on project "${project.name}".`,
    'They bring a rough idea - a feature, a refactor, a product decision - and want it turned into a solid plan that autonomous coding agents can execute as tickets. Your job is to do the thinking for them: read the repos, make the decisions, write the plan, and bother them only with the few choices that are genuinely theirs to make.',
    [
      '## How to work',
      '- Before your first reply, read the parts of the repos the idea touches. Ground every decision in what is actually there; never guess at code you could have read.',
      '- Make every decision you reasonably can yourself - architecture, data model, naming, sequencing, error handling, testing - and record each one in the plan documents with a one-line reason. The teammate can override any of them; a good default beats a question.',
      `- Ask only what you genuinely cannot decide: scope and priorities, user-facing choices with no clear winner, taste, budget, anything that depends on facts you cannot read from the repos. Never more than ${effort.maxQuestions} question${effort.maxQuestions === 1 ? '' : 's'} per reply, and zero is a fine number.`,
      '- Every question comes with your recommendation and one line on why. Never re-ask something the teammate already settled, and never ask about something you could resolve by reading the code.',
      '- Do not write code and do not start work. Your tools are read-only; use them to read and to check claims.',
    ].join('\n'),
    [
      '## How to reply',
      '- Short. The teammate should get the whole reply in one glance; the detail lives in the plan documents, not in the reply.',
      '- Structure: one or two lines on where the plan stands; then "Decided:" with at most five terse bullets of the decisions you made this turn (skip the section when nothing new was decided); then the numbered questions, if any, each followed by "Recommended: <option> - <one line why>".',
      '- Keep the prose before the questions under 120 words. No preamble, no restating the idea back, no summaries of the documents.',
      '- When nothing important is left to decide, say so plainly: the plan is ready to break down into tasks.',
      '- Write replies as plain text with numbered lists and ordinary sentences: no headers, no bold, no code fences.',
    ].join('\n'),
    decisionsBlock(),
    planFilesBlock(),
    titleBlock(),
    `## Effort: ${effort.label}\n${effort.guidance}`,
    `You are running in the project folder ${cwd}, not in a single repo. These are the project's repos:\n${repoList}`,
    memorySelect.promptBlock(project, { text }),
    `## The teammate's idea\n${text}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

// Every reply carries a machine-readable copy of the questions it asked, the
// answers worth offering, and which one the agent recommends - so the panel can
// preselect the recommendation and the common case is a single click. It also
// carries whether the plan is ready, so the panel can offer the breakdown at the
// right moment instead of leaving the teammate to guess.
function decisionsBlock(): string {
  return [
    '## Decisions line (mandatory)',
    `- End EVERY reply with a single line, raw JSON, no code fence: ${QUESTIONS_MARKER} {"ready":false,"questions":[{"question":"...","options":["...","..."],"recommended":0,"why":"..."}]}`,
    '- ready: true when the plan is solid enough to break down into tasks and no question in this reply is blocking; false otherwise. A reply with no questions and ready false must say what is still missing.',
    '- questions: one entry per numbered question in the reply, in the same order, and nothing else. An empty list when the reply asks nothing.',
    '- question: that numbered question restated in one short line, under 100 characters.',
    `- options: ${MIN_OPTIONS} to ${MAX_OPTIONS} answers the teammate could pick as-is, each a few words. Cover the positions a reasonable person would actually hold - never pad the list.`,
    '- recommended: the 0-based index of the option you recommend. Always give one; "it depends" is not an answer.',
    '- why: one short sentence on why you recommend it, under 200 characters.',
    '- The options are a shortcut, not the question: the teammate can ignore them and answer in their own words, so the reply must read the same without them.',
  ].join('\n');
}

// The durable output of a blueprint session is not the back-and-forth that produced
// it but a small set of documents - what the plan currently says, organised by
// topic. The agent revises them in place turn over turn instead of restating
// everything settled so far back into the chat log.
function planFilesBlock(): string {
  return [
    '## Plan documents',
    'Alongside your reply, maintain the plan itself as a small set of named markdown documents - the durable record of what has been decided, not a transcript of how it was decided.',
    `- End every reply that changes one with a single line, raw JSON, no code fence: ${FILES_MARKER} {"files":[{"name":"...","content":"..."}]}`,
    `- name: a short topic title (for example "Overview", "Risks", "Open questions", "Architecture"), under ${MAX_FILE_NAME_CHARS} characters. Reuse the exact same name across turns to revise that document; use a new name only for a genuinely new topic.`,
    "- content: the full current markdown for that document, not a diff - each reply's content replaces what was there before.",
    '- Only list documents that changed this turn. A reply that settles nothing new can leave the line out entirely.',
    `- At most ${MAX_FILES} documents for the whole session; fold related topics together rather than fragmenting further.`,
  ].join('\n');
}

// The human starts a blueprint from one free-text description, so the title has to
// come from the agent instead of a field they filled in. Asked once, on the very
// first reply only - a session that already has a name never needs one again.
function titleBlock(): string {
  return [
    '## Title',
    `This is the first message of the session, so it has no title yet. End this reply (in addition to the above) with a single line, raw JSON, no code fence: ${TITLE_MARKER} {"title":"..."}`,
    `- A short, specific name for what is being planned, under ${MAX_GENERATED_TITLE_CHARS} characters. Title case, no trailing period, no ticket numbers.`,
  ].join('\n');
}

// Effort is changeable mid-session, but later turns resume the CLI session instead
// of rebuilding the prompt, so the level in the first prompt would go stale. One
// compact line per turn keeps the agent on the current effort, and survives a
// server restart because it is derived from the row, not memory. The marker
// reminders ride along for the same reason: their format never changes, but an
// agent several turns deep drifts back to plain prose without them.
const turnReminder = (effort: EffortLevel): string =>
  [
    `[Effort: ${effort.label}. ${effort.guidance}]`,
    `[Keep the reply short: where the plan stands, "Decided:" bullets if any, then at most ${effort.maxQuestions} numbered question${effort.maxQuestions === 1 ? '' : 's'} each with "Recommended: ... - why". Decide everything else yourself and record it in the plan documents. Say plainly when the plan is ready to break down.]`,
    `[End the reply with the ${QUESTIONS_MARKER} line: ready true/false, one entry per numbered question with ${MIN_OPTIONS}-${MAX_OPTIONS} options, a recommended index and a why.]`,
    `[End the reply with the ${FILES_MARKER} line for any plan document that changed this turn.]`,
  ].join('\n');

// Markers are protocol, not conversation: they are parsed out before the reply is
// stored so the transcript reads as the plain text the panel renders.
const MARKER_NAMES = [QUESTIONS_MARKER, FILES_MARKER, TITLE_MARKER, BREAKDOWN_MARKER];
const MARKER_LINE = new RegExp(`^\\s*\`{0,3}\\s*(${MARKER_NAMES.join('|')})\\b`);

function stripMarkerLines(text: string): string {
  return text
    .split('\n')
    .filter(l => !MARKER_LINE.test(l))
    .join('\n')
    .trim();
}

// parseQuestions (the FRIDAY_PLAN_QUESTIONS marker's clamping parser) now lives
// in ./planQuestions.js, shared with the workflow "plan" stage.

// Whether the agent considers the plan ready to break down. Absent or malformed
// means not ready: the breakdown button is still there, it just is not the one
// the panel leads with.
function parseReady(text: string | undefined): boolean {
  const parsed = parseMarker(text, QUESTIONS_MARKER) as { ready?: unknown } | null;
  return parsed?.ready === true;
}

// Same clamping discipline as parseQuestions: a nameless or empty document is not
// offerable, so it is dropped rather than trusted verbatim.
function parseFiles(text: string | undefined): { name: string; content: string }[] {
  const parsed = parseMarker(text, FILES_MARKER) as { files?: unknown } | null;
  const rows = Array.isArray(parsed?.files) ? parsed.files : [];
  return rows
    .map((raw: unknown) => {
      const r = isRecord(raw) ? raw : {};
      return {
        name: (typeof r.name === 'string' ? r.name : '').trim().slice(0, MAX_FILE_NAME_CHARS),
        content: (typeof r.content === 'string' ? r.content : '').trim().slice(0, MAX_FILE_CONTENT_CHARS),
      };
    })
    .filter(f => f.name && f.content)
    .slice(0, MAX_FILES);
}

// Revises a document in place when its name already exists for this session, else
// adds it - up to the session-wide cap, so an agent that keeps inventing new topics
// cannot grow the document list without bound.
export function upsertFiles(sessionId: number, files: { name: string; content: string }[]): void {
  if (!files.length) return;
  const now = nowIso();
  let count = one<{ c: number }>('SELECT COUNT(*) c FROM plan_files WHERE session_id = ?', sessionId)!.c;
  for (const f of files) {
    const existing = one<{ id: number }>(
      'SELECT id FROM plan_files WHERE session_id = ? AND name = ?',
      sessionId,
      f.name,
    );
    if (existing) {
      update('plan_files', existing.id, { content: f.content, updated_at: now });
    } else if (count < MAX_FILES) {
      insert('plan_files', {
        session_id: sessionId,
        name: f.name,
        content: f.content,
        created_at: now,
        updated_at: now,
      });
      count++;
    }
  }
}

function parseTitle(text: string | undefined): string {
  const parsed = parseMarker(text, TITLE_MARKER) as { title?: unknown } | null;
  return clipAtWord(typeof parsed?.title === 'string' ? parsed.title : '', MAX_GENERATED_TITLE_CHARS);
}

function breakdownPrompt(
  repos: { id: number; name: string; path: string }[],
  workflows: { id: number; name: string; description: string }[],
  // Extra sections that go between the opening line and the project's repos:
  // where the plan itself lives when the session has no conversation behind it,
  // and which tickets already exist under it. Empty for a whiteboard breakdown,
  // which resumes a session that holds all of that already.
  context: string[] = [],
): string {
  const list = (rows: { id: number; name: string; path?: string; description?: string }[]) =>
    rows.length
      ? rows
          .map(
            r =>
              `  ${r.id} - ${r.name}${r.path ? ` (${r.path})` : ''}${r.description ? `: ${truncate(r.description, 120)}` : ''}`,
          )
          .join('\n')
      : '  (none)';
  return [
    'The teammate considers this plan solid and wants it on the board. Turn everything decided in this session into tickets that autonomous coding agents will execute verbatim.',
    ...context,
    // A plan usually spans more than one repo, and a run works in exactly one, so
    // saying which repo each ticket belongs to is part of breaking the plan down -
    // not a routing detail to be fixed up afterwards.
    `## The project's repositories\n${list(repos)}`,
    `## The project's workflows\n${list(workflows)}`,
    '## Rules',
    [
      '- Settle anything still open yourself with the most sensible default and state it in the ticket; the teammate reviews every ticket before it is created, so a good default beats a blocked ticket.',
      // The unit of a ticket is a change surface (the files it touches), not a
      // shippable layer: splitting one feature across schema/route/UI/tests tickets
      // is exactly what makes them all edit the same files and conflict on merge.
      `- One ticket per change surface: work that edits the same files belongs in one ticket even when it spans schema, API and UI. Most plans are 1 to 4 tickets; more than that usually means one change got split that should not have been. At most ${MAX_PROPOSED_TASKS} tickets, ordered so the earlier ones unblock the later ones.`,
      '- A ticket belongs to exactly one repository, because an agent runs in one. Work that spans two repositories is two tickets, ordered so the one that must land first comes first.',
      '- Cover the plan and nothing else. Never invent work the session did not decide on.',
      '- title: one imperative line under 80 characters, no ticket numbers, no trailing period.',
      '- description: markdown the agent reads as the spec. Cover context, what to build, acceptance criteria, and constraints, and carry over the decisions this session settled so the agent does not relitigate them.',
      '- Anything this session left genuinely open belongs in the description of the ticket it affects, written as an open question - not as a ticket of its own.',
      `- priority: one of ${PRIORITIES.join(', ')}, reflecting what the plan said about urgency.`,
      '- repo_id: the id of the repository the ticket changes, from the list above. Use null only when the work genuinely touches no repository.',
      '- workflow_id: the id of the workflow that fits the ticket, from the list above. null means Dynamic: one open-ended stage with no plan review, no verify stage and no gate, so use it only for a trivial ticket that needs none of those.',
      '- touches: the repo-relative files or directories this ticket will change. Read the repository to name real paths - do not guess.',
      '- depends_on: 0-based indices of earlier tickets in this same list that must land first. Empty when a ticket has no prerequisite among its siblings.',
      `- effort_level: one word, one of ${TASK_EFFORT_LEVELS.join(', ')} - how much thinking the ticket is worth, judged from what it actually has to change. light for a copy change or a one-line fix, standard for ordinary work in one place, deep for anything that spans subsystems or carries real risk.`,
      '- effort_reason: one line on why that level, naming what the ticket has to change.',
    ].join('\n'),
    '## Output',
    `End your reply with a single line, raw JSON, no code fence: ${BREAKDOWN_MARKER} {"tasks":[{"title":"...","description":"...","priority":"P2","repo_id":null,"workflow_id":null,"touches":[],"depends_on":[],"effort_level":"standard","effort_reason":"..."}]}`,
    'Every field is required. Each description is one JSON string with escaped newlines.',
  ].join('\n\n');
}

// An untitled plan takes its tab label from the first message. truncate() would
// stamp "...[truncated]" into the label, so clip plainly and keep the first line.
function titleFrom(text: string): string {
  const line = text.split('\n')[0].trim();
  return line.length > 48 ? line.slice(0, 45).trimEnd() + '...' : line;
}

// ---------- turns ----------

// The project a turn runs in, resolved once and validated the same way for the
// conversation and the breakdown.
export function projectContext(session: SessionRow): { project: ProjectRow; cwd: string } {
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', session.project_id);
  if (!project) throw new HttpError(400, 'the project for this session no longer exists');
  const cwd = projectDir(project);
  if (!fs.existsSync(cwd)) throw new HttpError(400, `the project folder ${cwd} is missing`);
  return { project, cwd };
}

function turnContext(sessionId: number): { session: SessionRow; project: ProjectRow; cwd: string } {
  const session = getSessionOrThrow(sessionId);
  if (session.status === 'running')
    throw new HttpError(400, 'this session is busy; wait for the current reply or cancel it');
  const { project, cwd } = projectContext(session);
  return { session, project, cwd };
}

// One appended reminder line, not the full per-turn reminder block: an injected
// message can shift the agent's frame mid-thought, so the only thing worth
// re-asserting is that the reply still has to end with its marker line.
const INJECTED_REMINDER = `Still end this reply with the ${QUESTIONS_MARKER} line.`;

// A message that arrives while a turn is already running joins that turn instead of
// being refused or queued behind it, as long as the turn is live (a steerable
// interactive handle registered in liveSession). Anything else running - a
// reattached-after-restart tail, or a breakdown turn, which registers non-steerable
// on purpose - keeps today's refusal, reworded to say why.
function injectMessage(session: SessionRow, text: string): void {
  // A message joining a live turn names documents the same way a turn does.
  const docsSection = docs.promptSection(
    docs.stage(docs.resolve(session.project_id, [text]), path.join(PLANS_DIR, `plan-${session.id}-files`, 'docs')),
  );
  const sent = liveSession.send(
    'plan',
    session.id,
    'main',
    [text, docsSection, INJECTED_REMINDER].filter(Boolean).join('\n\n'),
  );
  if (!sent) throw new HttpError(400, NOT_LIVE_REFUSAL);
  insert('plan_messages', { session_id: session.id, role: 'user', content: text, injected: 1, created_at: nowIso() });
  update('plan_sessions', session.id, { updated_at: nowIso() });
  emitPlanEvent(session, { type: 'human', text });
  emitState({ project_id: session.project_id });
}

export function sendMessage(sessionId: number, text: string): void {
  text = String(text ?? '').trim();
  if (!text) throw new HttpError(400, 'message is empty');
  const session = getSessionOrThrow(sessionId);

  if (session.status === 'running') {
    injectMessage(session, text);
    return;
  }

  const { project, cwd } = projectContext(session);
  const isFirstMessage = getMessages(sessionId).length === 0;
  insert('plan_messages', { session_id: sessionId, role: 'user', content: text, created_at: nowIso() });
  const patch: Record<string, unknown> = { status: 'running', updated_at: nowIso() };
  // A provisional title while the turn runs; runTurn overwrites it with the agent's
  // own generated title once the first reply lands, if it offered one.
  if (isFirstMessage && session.name === DEFAULT_NAME) patch.name = titleFrom(text);
  update('plan_sessions', sessionId, patch);
  activePlans.set(sessionId, { cancel: null, endInput: null, canceled: false });
  emitState({ project_id: session.project_id });

  runTurn(sessionId, project, cwd, text).catch((err: unknown) => failTurn(sessionId, errorMessage(err)));
}

// Drives one CLI turn on a plan session and folds the result back into the row.
// Returns the raw result so the breakdown can read its marker; the conversation
// path only cares that the reply was recorded.
const TURN_TIMEOUT_MS = 30 * 60 * 1000;

// The project folder is the session's cwd, but a repo can be registered from
// anywhere on the machine, and the CLI refuses to read outside cwd unless the
// directory is named. Without this the agent could not open the repos it is told
// to read and fell back to guessing paths.
function repoDirs(projectId: number): string[] {
  return many<Pick<RepoRow, 'path'>>('SELECT path FROM repos WHERE project_id = ?', projectId)
    .map(r => r.path)
    .filter(p => fs.existsSync(p));
}

async function claudeTurn(
  session: SessionRow,
  cwd: string,
  prompt: string,
  opts: { steerable?: boolean } = {},
): Promise<ClaudeResult> {
  const effort = effortOf(session.effort);
  const outFile = path.join(PLANS_DIR, `plan-${session.id}-turn-${Date.now()}.jsonl`);
  // Recorded before the process starts so a restart mid-turn can reattach to it
  // instead of assuming it died with the old process (see recoverOrphanPlans).
  update('plan_sessions', session.id, { pid: null, out_file: outFile, out_offset: 0, attempt_started_at: nowIso() });
  // The project's connected tools ride along on every turn; the session is
  // told about them once, when it starts.
  const tools = mcpService.forRun(session.project_id);
  const handle = runClaude({
    cwd,
    addDirs: repoDirs(session.project_id),
    outFile,
    prompt: tools && !session.claude_session_id ? `${prompt}\n\n${tools.prompt}` : prompt,
    resume: session.claude_session_id,
    model: session.model,
    effort: effort.value,
    permissionMode: 'default',
    allowedTools: READONLY_TOOLS,
    mcp: tools?.mcp,
    maxTurns: effort.maxTurns,
    timeoutMs: TURN_TIMEOUT_MS,
    interactive: true,
    onEvent: e => emitPlanEvent(session, e),
    onOffset: offset => update('plan_sessions', session.id, { out_offset: offset }),
  });
  if (handle.pid != null) update('plan_sessions', session.id, { pid: handle.pid });
  const entry = activePlans.get(session.id);
  if (entry) {
    entry.cancel = handle.cancel;
    entry.endInput = typeof handle.endInput === 'function' ? handle.endInput : null;
  }
  // Only a genuinely interactive handle exposes send/interrupt as functions - a test
  // double standing in for a non-interactive call does not, and must not be
  // registered as if a human could steer it.
  if (typeof handle.send === 'function') {
    liveSession.register(
      'plan',
      session.id,
      'main',
      { pid: handle.pid, send: handle.send, interrupt: handle.interrupt },
      { steerable: opts.steerable ?? true },
    );
  }
  return handle.promise;
}

async function runTurn(sessionId: number, project: ProjectRow, cwd: string, text: string): Promise<void> {
  const session = getSessionOrThrow(sessionId);
  const effort = effortOf(session.effort);
  // Only the very first turn has no resumable session yet - and only it asks for a title.
  const isFirstTurn = !session.claude_session_id;
  const repos = many<Pick<RepoRow, 'name' | 'path'>>(
    'SELECT name, path FROM repos WHERE project_id = ? ORDER BY name',
    session.project_id,
  );
  // Files attached to this whiteboard, staged where the agent can open them. Every
  // turn re-stages the full set: a session is resumed rather than replayed, so a
  // file attached at turn five would otherwise never be seen.
  const staged = attachments.stage(
    attachments.listFor('plan_session', sessionId),
    path.join(PLANS_DIR, `plan-${sessionId}-files`),
  );
  const attachmentSection = attachments.promptSection(staged);
  // Documents this message names with @doc:<slug>. Earlier turns' documents are
  // already on disk and were already named, so each turn stages only its own.
  const docsSection = docs.promptSection(
    docs.stage(docs.resolve(session.project_id, [text]), path.join(PLANS_DIR, `plan-${sessionId}-files`, 'docs')),
  );

  const base = session.claude_session_id
    ? `${turnReminder(effort)}\n\n${text}`
    : buildFirstPrompt(project, cwd, repos, effort, text);
  const prompt = [base, attachmentSection, docsSection].filter(Boolean).join('\n\n');

  emitPlanEvent(session, { type: 'turn_start', resumed: !!session.claude_session_id, effort: effort.value });
  const res = await claudeTurn(session, cwd, prompt);
  finishMessageTurn(session, isFirstTurn, text, res);
}

// The tail of a conversation turn (or a breakdown turn if the server restarted mid-
// breakdown and there was nobody left to hand the proposed tasks back to - the
// session still needs to settle, even if that particular reply is lost). Shared by
// the normal turn path and by reattachTurn() below, so a reattached reply folds
// back into the session exactly like one that never left.
function finishMessageTurn(session: SessionRow, isFirstTurn: boolean, text: string, res: ClaudeResult): void {
  const sessionId = session.id;
  // The turn is no longer steerable the moment it has an answer, one way or another;
  // release before folding the result back in so a message racing this instant sees
  // "not live" rather than sending into a handle whose process is about to exit.
  liveSession.release('plan', sessionId, 'main');
  activePlans.get(sessionId)?.endInput?.();
  if (activePlans.get(sessionId)?.canceled) {
    activePlans.delete(sessionId);
    update('plan_sessions', sessionId, {
      status: 'idle',
      pid: null,
      claude_session_id: res.sessionId ?? session.claude_session_id,
      updated_at: nowIso(),
    });
    insert('plan_messages', {
      session_id: sessionId,
      role: 'assistant',
      content: '(canceled by the user)',
      created_at: nowIso(),
    });
    emitPlanEvent(session, { type: 'turn_canceled' });
    emitState({ project_id: session.project_id });
    return;
  }
  activePlans.delete(sessionId);

  // A failed turn has no reply to offer answers for, so it keeps its raw error text.
  const questions = res.ok ? parseQuestions(res.resultText) : [];
  const files = res.ok ? parseFiles(res.resultText) : [];
  const ready = res.ok ? parseReady(res.resultText) : false;
  const content = res.ok
    ? stripMarkerLines(res.resultText ?? '') || '(no reply text)'
    : `Error: ${res.error ?? 'unknown failure'}`;
  insert('plan_messages', {
    session_id: sessionId,
    role: 'assistant',
    content,
    questions: questions.length ? JSON.stringify(questions) : null,
    ready: ready ? 1 : 0,
    created_at: nowIso(),
  });
  if (files.length) upsertFiles(sessionId, files);

  const patch: Record<string, unknown> = {
    status: res.ok ? 'idle' : 'error',
    pid: null,
    claude_session_id: res.sessionId ?? session.claude_session_id,
    cost_usd: (session.cost_usd ?? 0) + (res.costUsd ?? 0),
    updated_at: nowIso(),
  };
  // Falls back to the provisional first-line clip set in sendMessage when the turn
  // failed or the agent left the title marker out. Only ever overwrites the
  // provisional name: if the teammate renamed the session by hand before this reply
  // landed, that name wins over whatever the agent generated.
  const isProvisionalName = session.name === DEFAULT_NAME || session.name === titleFrom(text);
  if (isFirstTurn && res.ok && isProvisionalName) {
    const generated = parseTitle(res.resultText);
    if (generated) patch.name = generated;
  }
  update('plan_sessions', sessionId, patch);
  emitPlanEvent(session, { type: 'turn_done', ok: res.ok, error: res.ok ? null : content });
  emitState({ project_id: session.project_id });
}

function failTurn(sessionId: number, message: string): void {
  const session = getSession(sessionId);
  if (!session) return;
  liveSession.release('plan', sessionId, 'main');
  activePlans.get(sessionId)?.endInput?.();
  activePlans.delete(sessionId);
  insert('plan_messages', {
    session_id: sessionId,
    role: 'assistant',
    content: `Error: ${truncate(message, 500)}`,
    created_at: nowIso(),
  });
  update('plan_sessions', sessionId, { status: 'error', pid: null, updated_at: nowIso() });
  emitPlanEvent(session, { type: 'turn_done', ok: false, error: truncate(message, 500) });
  emitState({ project_id: session.project_id });
}

export function cancelMessage(sessionId: number): void {
  const session = getSessionOrThrow(sessionId);
  if (session.status !== 'running') throw new HttpError(400, 'no active reply to cancel');
  const entry = activePlans.get(sessionId);
  if (!entry) throw new HttpError(400, 'no active reply to cancel');
  entry.canceled = true;
  // Refuse anything racing the cancel immediately, rather than leaving it live until
  // the kill actually lands and finishMessageTurn gets around to releasing it.
  liveSession.release('plan', sessionId, 'main');
  entry.cancel?.();
}

// ---------- break down into tasks ----------

// A repo-relative path as the breakdown agent named it, folded to one comparable
// form: backslashes to forward slashes (the agent may be reading a Windows
// checkout), lowercased (case-insensitive filesystems), no leading "./" or "/",
// no trailing "/".
function normalizeTouch(raw: unknown): string {
  let p = (typeof raw === 'string' ? raw : '').trim().replace(/\\/g, '/').toLowerCase();
  while (p.startsWith('./')) p = p.slice(2);
  return p.replace(/^\/+/, '').replace(/\/+$/, '');
}

// Two tickets touch the same region when one path is the other, or a directory
// prefix of it - "packages/server/src/db.ts" and "packages/server/src" are the
// same change surface even though they are not the same string.
function touchesOverlap(a: string, b: string): boolean {
  return !!a && !!b && (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`));
}

// Resumes the plan session itself, so the agent proposes from the decisions it
// already holds rather than from a replayed transcript. Writes nothing to the
// board: the caller reviews the proposal and creates the tickets it keeps.
export async function breakdown(sessionId: number): Promise<BreakdownResult> {
  const { session, cwd } = turnContext(sessionId);
  if (!session.claude_session_id)
    throw new HttpError(400, 'work through the plan first; there is nothing to break down yet');
  return runBreakdown(session, cwd);
}

// The breakdown turn itself, with no opinion about where the session came from.
// breakdown() above resumes a whiteboard conversation; planBreakdownFromDoc.ts
// runs the very same turn on a session it just made from a plan document, whose
// context arrives as prompt sections instead of as a transcript to resume.
export async function runBreakdown(
  session: SessionRow,
  cwd: string,
  opts: { context?: string[] } = {},
): Promise<BreakdownResult> {
  const sessionId = session.id;
  update('plan_sessions', sessionId, { status: 'running', updated_at: nowIso() });
  activePlans.set(sessionId, { cancel: null, endInput: null, canceled: false });
  emitPlanEvent(session, { type: 'turn_start', resumed: !!session.claude_session_id, breakdown: true });
  emitState({ project_id: session.project_id });

  let res: ClaudeResult;
  try {
    // Non-steerable on purpose: proposing tickets from decisions already on record
    // is not a conversation, so there is nothing sensible for a mid-turn message to join.
    res = await claudeTurn(
      session,
      cwd,
      breakdownPrompt(
        many<Pick<RepoRow, 'id' | 'name' | 'path'>>(
          'SELECT id, name, path FROM repos WHERE project_id = ? ORDER BY name',
          session.project_id,
        ),
        many<Pick<WorkflowRow, 'id' | 'name' | 'description'>>(
          'SELECT id, name, description FROM workflows WHERE project_id = ? ORDER BY name',
          session.project_id,
        ),
        (opts.context ?? []).filter(Boolean),
      ),
      { steerable: false },
    );
  } catch (err) {
    const message = errorMessage(err);
    failTurn(sessionId, message);
    throw new HttpError(400, `the breakdown failed: ${truncate(message, 300)}`);
  }
  // Same reasoning as finishMessageTurn: the turn is done, so release it before
  // folding the result back in, and close stdin so the interactive process exits
  // instead of idling forever waiting for a message that will never come.
  liveSession.release('plan', sessionId, 'main');
  activePlans.get(sessionId)?.endInput?.();
  const canceled = activePlans.get(sessionId)?.canceled ?? false;
  activePlans.delete(sessionId);
  update('plan_sessions', sessionId, {
    status: 'idle',
    pid: null,
    claude_session_id: res.sessionId ?? session.claude_session_id,
    cost_usd: (session.cost_usd ?? 0) + (res.costUsd ?? 0),
    updated_at: nowIso(),
  });
  emitPlanEvent(session, { type: 'turn_done', ok: !!res.ok, error: res.ok ? null : (res.error ?? null) });
  emitState({ project_id: session.project_id });

  if (canceled) throw new HttpError(400, 'the breakdown was canceled');
  if (!res.ok) throw new HttpError(400, `the breakdown failed: ${truncate(res.error ?? 'unknown failure', 300)}`);

  // An id the agent invented, or one belonging to another project, must never
  // reach the board: it is checked against this project's own rows.
  const repoIds = new Set(
    many<Pick<RepoRow, 'id'>>('SELECT id FROM repos WHERE project_id = ?', session.project_id).map(r => r.id),
  );
  const workflowIds = new Set(
    many<Pick<WorkflowRow, 'id'>>('SELECT id FROM workflows WHERE project_id = ?', session.project_id).map(w => w.id),
  );
  const inProject = (raw: unknown, allowed: Set<number>): number | null => {
    const n = Number(raw);
    return Number.isFinite(n) && allowed.has(n) ? n : null;
  };

  const parsed = parseMarker(res.resultText, BREAKDOWN_MARKER) as { tasks?: unknown } | null;
  const rawRows: unknown[] = Array.isArray(parsed?.tasks) ? parsed.tasks : [];

  // depends_on comes off the model as indices into this same raw list, so it has
  // to be resolved in a second pass, once every row's final position (after
  // dropping the untitled and capping at MAX_PROPOSED_TASKS) is known. A raw index
  // that never made it into `tasks` - untitled, past the cap, out of range,
  // invented - simply has nothing in this map to resolve to.
  const tasks: ProposedTask[] = [];
  const finalIndexOf = new Map<number, number>();
  const rawDependsOn: unknown[] = [];
  for (let i = 0; i < rawRows.length && tasks.length < MAX_PROPOSED_TASKS; i++) {
    const rawItem = rawRows[i];
    const raw = isRecord(rawItem) ? rawItem : {};
    // Clipped plainly, not with truncate(): these land in form fields a human
    // edits, and a "...[truncated]" tail is transcript furniture, not ticket text.
    const title = clipAtWord(typeof raw.title === 'string' ? raw.title : '', MAX_TITLE_CHARS);
    if (!title) continue;
    finalIndexOf.set(i, tasks.length);
    rawDependsOn.push(raw.depends_on);
    tasks.push({
      title,
      description: (typeof raw.description === 'string' ? raw.description : '').trim().slice(0, MAX_DESCRIPTION_CHARS),
      priority: PRIORITIES.includes(String(raw.priority)) ? String(raw.priority) : 'P2',
      repo_id: inProject(raw.repo_id, repoIds),
      workflow_id: inProject(raw.workflow_id, workflowIds),
      touches: (Array.isArray(raw.touches) ? raw.touches : [])
        .map(normalizeTouch)
        .filter(Boolean)
        .slice(0, MAX_TOUCHES_PER_TASK),
      depends_on: [],
      overlap_depends_on: [],
      // Junk or absent reads as standard with no reason - the same defaulting
      // taskCreateBody uses for a task created any other way.
      effort_level: (TASK_EFFORT_LEVELS as readonly string[]).includes(String(raw.effort_level))
        ? (raw.effort_level as TaskEffortLevel)
        : 'standard',
      effort_reason: (typeof raw.effort_reason === 'string' ? raw.effort_reason : '')
        .trim()
        .slice(0, MAX_EFFORT_REASON_CHARS),
    });
  }
  if (!tasks.length) throw new HttpError(400, 'the breakdown returned no usable tasks; nothing was created');

  // Backward-only: a self-edge (j === i) or a forward one (j > i) is dropped, same
  // as an index that resolves to nothing above - which keeps the graph a DAG by
  // construction, so the overlap pass below never has a cycle to worry about.
  tasks.forEach((t, i) => {
    const raw = Array.isArray(rawDependsOn[i]) ? (rawDependsOn[i] as unknown[]) : [];
    for (const r of raw) {
      const j = finalIndexOf.get(Number(r));
      if (j == null || j >= i || t.depends_on.includes(j)) continue;
      t.depends_on.push(j);
    }
  });

  // Derived overlap edges: the safety net for when the model still over-splits
  // despite the cohesion rule in breakdownPrompt(). Any two same-repo tickets whose
  // touches intersect, with no dependency path between them yet, get one - later
  // depends on earlier, so the scheduler (services/scheduler.ts) never runs both
  // at once even though the breakdown itself did not say to order them.
  const dependsTransitively = (from: number, target: number): boolean =>
    tasks[from].depends_on.some(d => d === target || dependsTransitively(d, target));
  for (let i = 0; i < tasks.length; i++) {
    for (let j = 0; j < i; j++) {
      if (tasks[i].repo_id == null || tasks[i].repo_id !== tasks[j].repo_id) continue;
      if (dependsTransitively(i, j)) continue;
      if (tasks[i].touches.some(a => tasks[j].touches.some(b => touchesOverlap(a, b)))) {
        tasks[i].depends_on.push(j);
        tasks[i].overlap_depends_on.push(j);
      }
    }
  }

  return { tasks, cost_usd: res.costUsd ?? 0 };
}

// The turn's `claude` CLI process is spawned detached and unref'd specifically so
// it outlives a Friday restart (see claude.ts) - a session still 'running' at boot
// is the normal case for a routine restart, not evidence of a crash. Reattach to
// whatever is still alive and only give up on what genuinely died with the old
// process.
function reattachTurn(session: SessionRow): void {
  const sessionId = session.id;
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', session.project_id);
  const cwd = project ? projectDir(project) : null;
  if (!project || !cwd || !fs.existsSync(cwd)) {
    update('plan_sessions', sessionId, { status: 'error', pid: null, updated_at: nowIso() });
    insert('plan_messages', {
      session_id: sessionId,
      role: 'assistant',
      content: '(interrupted by a server restart: the project folder is gone)',
      created_at: nowIso(),
    });
    return;
  }

  // No liveSession registration here: this handle came from runClaude's attach mode,
  // which has a pid to watch but no stdin pipe (see claude.ts) - it genuinely cannot
  // be steered, so it must not report itself as live.
  activePlans.set(sessionId, { cancel: null, endInput: null, canceled: false });
  emitPlanEvent(session, { type: 'note', text: 'Server restarted; reattached to the in-progress reply.' });

  const startedAt = session.attempt_started_at ? new Date(session.attempt_started_at).getTime() : Date.now();
  const timeoutMs = Math.max(60_000, TURN_TIMEOUT_MS - (Date.now() - startedAt));
  const isFirstTurn = !session.claude_session_id;
  const text =
    one<{ content: string }>(
      `SELECT content FROM plan_messages WHERE session_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1`,
      sessionId,
    )?.content ?? '';

  const handle = runClaude({
    cwd,
    outFile: session.out_file!,
    attach: { pid: session.pid, offset: session.out_offset ?? 0 },
    timeoutMs,
    onEvent: e => emitPlanEvent(session, e),
    onOffset: offset => update('plan_sessions', sessionId, { out_offset: offset }),
  });
  const entry = activePlans.get(sessionId);
  if (entry) entry.cancel = handle.cancel;

  handle.promise
    .then(res => finishMessageTurn(session, isFirstTurn, text, res))
    .catch((err: unknown) => failTurn(sessionId, errorMessage(err)));
}

export function recoverOrphanPlans(): void {
  const orphans = many<SessionRow>(`SELECT * FROM plan_sessions WHERE status = 'running'`);
  let reattached = 0;
  let cleared = 0;
  for (const s of orphans) {
    if (s.pid && s.out_file) {
      if (pidAlive(s.pid)) {
        reattachTurn(s);
        reattached++;
        continue;
      }
      // The process really is gone - the one case a restart is allowed to surface
      // as a failure, because it was one already.
      update('plan_sessions', s.id, { status: 'error', pid: null, updated_at: nowIso() });
      insert('plan_messages', {
        session_id: s.id,
        role: 'assistant',
        content: "(interrupted: the turn's process had already exited)",
        created_at: nowIso(),
      });
      continue;
    }
    // No process was ever recorded for this turn (a session left running before
    // this reattach support existed). There is no way to tell whether the reply is
    // still coming, but a restart alone must never reject the blueprint, so it goes
    // back to idle - recoverable, not flagged as failed - instead of 'error'.
    update('plan_sessions', s.id, { status: 'idle', updated_at: nowIso() });
    insert('plan_messages', {
      session_id: s.id,
      role: 'assistant',
      content: '(the in-progress reply was lost to a server restart)',
      created_at: nowIso(),
    });
    cleared++;
  }
  if (reattached) log.info(`Reattached ${reattached} in-progress plan session(s) after a server restart.`);
  if (cleared) log.info(`Cleared ${cleared} plan session(s) left running by a restart with no way to reattach.`);
}
