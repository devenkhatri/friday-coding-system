import fs from 'node:fs';
import path from 'node:path';
import { one, many, insert, update, run as dbRun, parseJson, getSetting } from '../db.js';
import type {
  AssistantSessionRow,
  AssistantTurnRow,
  ProjectRow,
  TaskRow,
  QuestionRow,
  RunRow,
  UserRow,
  LabelRow,
  WorkflowRow,
  PlanSessionRow,
  RepoRow,
  CommentRow,
  TaskActivityRow,
  TaskDraftRow,
} from '../db/rows.js';
import type { AgentChoice, AiDraft, StageDef, StageState, User, WorkflowDef } from '@friday/shared';
import { runClaude } from './claude.js';
import * as warm from './warmClaude.js';
import { runAs } from './builtinAgents.js';
import * as habits from './habits.js';
import * as assistantMemory from './assistantMemory.js';
import * as goals from './goals.js';
import * as skills from './skills.js';
import * as learning from './learning.js';
import * as runner from './runner.js';
import * as scheduler from './scheduler.js';
import * as planMode from './planMode.js';
import * as improve from './improve.js';
import * as memory from './memory.js';
import * as spec from './spec.js';
import { executeJobAction, jobsQuery, jobsSnapshot } from './assistantJobs.js';
import { noteTaskDone } from './featureShipped.js';
import { projectRole } from '../auth.js';
import { createTask, taskNumber, taskNumberMap, taskIdByNumber, displayId, defaultWorkflowId } from './tasks.js';
import { startTask } from './startTask.js';
import { DATA_DIR } from '../env.js';
import { emitState } from '../sse.js';
import { nowIso, truncate, parseMarker, asRecord, errorMessage, HttpError } from '../util.js';
import { z } from '../validate.js';
import { log } from '../log.js';

// The Friday assistant: a conversation that can do everything the UI does.
//
// Each user has at most one open session. A turn takes what the person said
// (typed or transcribed) plus where they are in the app, hands it to Claude with
// a snapshot of what the app knows and a catalogue of actions, and gets back one
// short thing to say and a list of actions. Data actions run here, against the
// same services the routes use; UI actions (navigate, open a task) go back to
// the browser that asked. The Claude session is resumed turn over turn, so
// "move it to ready" after "open the login task" just works.
//
// The brain has no tools of its own: everything it can know is in the snapshot,
// and anything it needs to look up is a `query` action, answered in a second
// pass of the same turn. That keeps a turn to one or two CLI calls.

const ASSIST_DIR = path.join(DATA_DIR, 'assistant');
const MARKER = 'FRIDAY_ASSIST';
// A session that has been quiet this long starts fresh next time: the context
// that made "it" unambiguous is gone.
const SESSION_IDLE_MS = 30 * 60 * 1000;
const TURN_TIMEOUT_MS = 90 * 1000;
const MAX_TASKS_IN_SNAPSHOT = 60;
const MAX_WHITEBOARDS_IN_SNAPSHOT = 15;
// A lookup's answer is pasted into the second pass of the same turn, so it is
// bounded: reading is wide, not unlimited.
const MAX_QUERY_CHARS = 6000;

// ---------- reading free-form JSON ----------
//
// The actions, the drafts and the API's replies are JSON a model wrote: every
// field is read, never trusted. These two are the whole of that coercion, kept
// as functions so the value is still `unknown` where it is stringified - an
// object becomes "[object Object]" and is refused by the check after it, which
// is exactly what the hand-written String(x ?? '') calls did. util's str() is a
// different rule (a string or nothing); this one keeps a number or a boolean a
// model sent, the way String() always did here.
const stringify = (v: unknown): string => String(v);
const asText = (v: unknown, fallback = ''): string => (v === null || v === undefined ? fallback : stringify(v));

// clickables: the labels of everything pressable on the screen the person is
// looking at, read by the browser at the moment they spoke. They are what makes
// `click` general: nothing here is hardcoded per page or per element.
// scrollables: the same idea for the regions that scroll. The app has no single
// page scroll - the board is three independent columns - so "scroll down" only
// means something against this list, in the order the browser saw them.
export interface Context {
  path?: string;
  project_id?: number | null;
  task_id?: number | null;
  clickables?: string[];
  scrollables?: string[];
  // A ticket being drafted in the New Task dialog right now, and the draft row it
  // was opened from (null when the human started from a blank form). It is not on
  // the board yet, so discarding or confirming it goes through the dialog itself.
  draft?: { id: number | null } | null;
  // The whiteboard session open on the Plan page right now, so "this whiteboard"
  // resolves without the person naming it.
  whiteboard_id?: number | null;
  // The desktop app can hand over a screenshot of the screen; a browser tab cannot.
  can_see_screen?: boolean;
}

// A screenshot the client took of the person's screen, for one turn only.
export interface Screen {
  data: string;
  media_type: string;
}

// close_draft and confirm_draft press the open New Task dialog's own Close and
// Create: the dialog holds what the human has typed, so only it can throw that
// away or file it.
// scroll moves one of the regions the browser reported, named in `label` like a
// click's target; direction and amount say by how much.
export interface UiAction {
  type: 'navigate' | 'open_task' | 'toast' | 'click' | 'close_draft' | 'confirm_draft' | 'scroll';
  path?: string;
  project_id?: number;
  task_id?: number;
  draft_id?: number;
  text?: string;
  label?: string;
  direction?: ScrollDirection;
  amount?: ScrollAmount;
  // A click whose label was never read from the screen it will land on: a
  // navigate or open_task earlier in the same action list is taking them
  // there first (step 6.3). The browser presses it once the page has loaded,
  // rather than the server refusing a label it had no way to have seen yet.
  deferred?: boolean;
}

export type ScrollDirection = 'down' | 'up' | 'top' | 'bottom';
export type ScrollAmount = 'page' | 'bit';
const SCROLL_DIRECTIONS: readonly string[] = ['down', 'up', 'top', 'bottom'];
const isScrollDirection = (v: string): v is ScrollDirection => SCROLL_DIRECTIONS.includes(v);

export interface ExecutedAction {
  type: string;
  ok: boolean;
  label: string; // "Created #31 Fix login redirect"
  detail?: string; // error text, or the answer to a query
  task_id?: number;
  project_id?: number;
  // The draft a create_task just started. The voice assistant needs it to tell
  // its own ticket finishing from anybody else's when the "ready" event arrives
  // (step 6.2); the title cannot do that job, because the drafting agent is
  // free to rename the ticket it writes.
  draft_id?: number;
  // The operator job an operate action started.
  job_id?: number;
}

export interface TurnResult {
  session_id: number;
  turn_id: number;
  say: string;
  actions: ExecutedAction[];
  ui: UiAction[];
  done: boolean;
  cost_usd: number;
  // Friday asked to look at the screen: the client takes a screenshot and says
  // the same thing again with it attached. Nothing was said or done this pass.
  needs_screen?: boolean;
  // The operator job this turn handed the goal to, when it did.
  job_id?: number;
}

type SessionRow = AssistantSessionRow;

// What a turn carries of the person: the name it says out loud, and the id and
// role every permission check reads. The routes hold the whole user record; a
// turn is only ever given this much of it.
export interface TurnUser {
  id: number;
  name: string;
  role: string;
}
type ActingUser = Pick<TurnUser, 'id' | 'role'>;
type NamedUser = Pick<TurnUser, 'id' | 'name'>;

// projectRole reads the id and the role and nothing else, so a turn's user is
// already all of it: the assertion narrows what is asked of the record, it does
// not invent anything that is missing.
const roleIn = (user: ActingUser, projectId: number) => projectRole(user as User, projectId);

// improve and planMode still hand back `any` from their public helpers. These
// wrappers are the one place in this file where that shape is named, so nothing
// below ever touches an untyped value.
const listDrafts = (projectId: number): AiDraft[] => {
  const rows: unknown = improve.listDrafts(projectId);
  return rows as AiDraft[];
};

// Enough of a whiteboard to name one, wherever it was read from: the Plan page's
// own list, or the row behind an id.
type WhiteboardRef = Pick<PlanSessionRow, 'id' | 'project_id' | 'name' | 'status' | 'updated_at'>;
const listWhiteboards = (projectId: number): WhiteboardRef[] => {
  const rows: unknown = planMode.listSessions(projectId);
  return rows as WhiteboardRef[];
};

// What was said on a whiteboard, most recent last.
type WhiteboardMessage = { role: string; content: string };
const whiteboardMessages = (sessionId: number): WhiteboardMessage[] => {
  const rows: unknown = planMode.getMessages(sessionId);
  return rows as WhiteboardMessage[];
};

const busy = new Set<number>();
const reinforcedThisSession = new Map<number, Set<number>>();

// ---------- sessions ----------

// staleSessionId is the session just ended for going idle, when there was one -
// its turns still hold anything Friday was asked to keep an eye on, and the
// caller carries that forward into the new session's first prompt.
function openSession(userId: number): { session: SessionRow; staleSessionId: number | null } {
  const s = one<SessionRow>(
    `SELECT * FROM assistant_sessions WHERE user_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1`,
    userId,
  );
  if (s && Date.now() - new Date(s.updated_at).getTime() < SESSION_IDLE_MS) return { session: s, staleSessionId: null };
  if (s) update('assistant_sessions', s.id, { status: 'ended', updated_at: nowIso() });
  const now = nowIso();
  const id = insert('assistant_sessions', {
    user_id: userId,
    claude_session_id: null,
    status: 'open',
    cost_usd: 0,
    created_at: now,
    updated_at: now,
  });
  return {
    session: one<SessionRow>('SELECT * FROM assistant_sessions WHERE id = ?', id)!,
    staleSessionId: s ? s.id : null,
  };
}

// What a standing instruction ("keep an eye on it, then...") looks like once the
// idle window has closed the conversation it was made in: a few lines so Friday
// does not have to be told again, not the full transcript.
function idleRecap(sessionId: number, userName: string): string {
  const history = many<Pick<AssistantTurnRow, 'role' | 'text'>>(
    'SELECT role, text FROM assistant_turns WHERE session_id = ? ORDER BY id DESC LIMIT ?',
    sessionId,
    HISTORY_TURNS,
  ).reverse();
  if (!history.length) return '';
  return `\n\n## Before a pause, earlier in this conversation\n${history.map(t => `${t.role === 'user' ? userName : 'You'}: ${truncate(String(t.text), 300)}`).join('\n')}`;
}

// A closed conversation is read once by the memory keeper, in the background.
function formMemories(userId: number, sessionId: number): void {
  const turns = many<Pick<AssistantTurnRow, 'role' | 'text'>>(
    'SELECT role, text FROM assistant_turns WHERE session_id = ? ORDER BY id DESC LIMIT 40',
    sessionId,
  ).reverse();
  if (!turns.length) return;
  void assistantMemory.form(userForPrompt(userId), {
    source: 'turn',
    sourceId: sessionId,
    transcript: turns.map(t => `${t.role}: ${t.text}`).join('\n'),
  });
}

export function endSession(userId: number): void {
  const s = one<SessionRow>(
    `SELECT * FROM assistant_sessions WHERE user_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1`,
    userId,
  );
  if (s) {
    update('assistant_sessions', s.id, { status: 'ended', updated_at: nowIso() });
    formMemories(userId, s.id);
  }
  warm.endWarm(warmKey(userId, 'talk'));
  warm.endWarm(warmKey(userId, 'query'));
}

// A turn is at most two CLI passes (say() below): one that talks to the person
// and, only when that pass looked something up, one that finishes the turn
// with the answer. Each gets its own warm process and its own key, so the fast
// model answering out loud is never blocked behind the slower model still
// digesting a lookup.
const warmKey = (userId: number, pass: 'talk' | 'query') => `assistant:${userId}:${pass}`;

// The talk and query warm processes are plain brains with no tools at all
// (reverting step 6.4's WARM_TOOLS = ['Read']): reading the CLI's own
// transcript of a live turn (docs/voice-fix-plan.md, the readiness wave)
// showed the model calling Read twice on an ordinary spoken question -
// "which project was active most recently?" - reading files in the working
// directory about "memory" and answering nonsense, 6.5s for a turn that
// needed none of that. A screenshot pass, the one turn that genuinely needs
// to read a file, goes through the cold runClaude fallback instead (see
// say() below), exactly as it did before step 6.4.
const NO_TOOLS: string[] = [];

// The name systemPrompt below greets by. prewarm is only ever given an id -
// the route that calls it on panel-open or wake-word-armed has no reason to
// load a whole user for a background warm-up - so the row is looked up here.
// One that is somehow missing (a stale id, an id nobody seeded) still gets a
// warm process; a generic name beats no warm-up at all.
function userForPrompt(userId: number): NamedUser {
  return (
    one<Pick<UserRow, 'id' | 'name'>>('SELECT id, name FROM users WHERE id = ?', userId) ?? {
      id: userId,
      name: 'there',
    }
  );
}

// Start this user's warm CLI process now (panel opened, app started), so the
// first spoken request is not the one that pays for start-up. A no-op when an
// API key makes the warm process unnecessary.
//
// keep marks the process as always-on (step 6.1): while the desktop's wake
// word is armed, the process is exempt from the idle reaper and is brought
// back on its own if it ever goes away, so the first turn after standing idle
// for an hour still finds it warm. Turning the wake word off releases that
// again with releaseWarm below, back to the ordinary 30-minute idle rule.
export function prewarm(userId: number, keep = false): void {
  if (apiKey()) return;
  const talkKey = warmKey(userId, 'talk');
  const queryKey = warmKey(userId, 'query');
  // Both processes are plain brains (docs/voice-fix-plan.md, Findings B):
  // every instruction they need rides on this system prompt instead of the
  // machine's other MCP servers and a few seconds of thinking before the
  // first word.
  const extras = { systemPrompt: systemPrompt(userForPrompt(userId)), noMcp: true };
  const talk = talkAgent();
  const query = queryAgent();
  if (keep) {
    warm.keepWarm(talkKey, talk.model, NO_TOOLS, { ...extras, effort: talk.effort });
    warm.keepWarm(queryKey, query.model, NO_TOOLS, { ...extras, effort: query.effort });
  } else {
    warm.prewarm(talkKey, talk.model, NO_TOOLS, { ...extras, effort: talk.effort });
    warm.prewarm(queryKey, query.model, NO_TOOLS, { ...extras, effort: query.effort });
  }
}

// The wake word was turned off: this user's warm processes go back to being
// reaped like any other after 30 minutes idle, instead of being kept forever.
export function releaseWarm(userId: number): void {
  warm.releaseWarm(warmKey(userId, 'talk'));
  warm.releaseWarm(warmKey(userId, 'query'));
}

// Whether this user's brain can answer a spoken request without also paying
// for a cold CLI start (docs/voice-fix-plan.md, step 6.1): the panel polls
// this so it can show "warming up" instead of a spoken request just seeming
// to hang. `ready` looks only at the talk process - the one every turn opens
// with - because the query process only matters once a turn actually looks
// something up, and making the panel wait on both would report "not ready"
// for longer than a person would ever notice a difference.
export type BrainState = warm.WarmState;
export interface BrainStatus {
  talk: BrainState;
  query: BrainState;
  ready: boolean;
}

export function brainStatus(userId: number): BrainStatus {
  // An API key skips the warm CLI pool entirely (see apiTurn below), so there
  // is no cold start to report: the brain is always as ready as the API call
  // itself, which is what "ready" is standing in for here.
  if (apiKey()) return { talk: 'ready', query: 'ready', ready: true };
  const talk = warm.warmState(warmKey(userId, 'talk'));
  const query = warm.warmState(warmKey(userId, 'query'));
  return { talk, query, ready: talk === 'ready' };
}

// One turn as the panel reads it back: the row, with its actions parsed.
export interface HistoryTurn extends Omit<AssistantTurnRow, 'role' | 'actions'> {
  role: 'user' | 'assistant';
  actions: ExecutedAction[];
}

export function history(userId: number, limit = 40): { session: SessionRow | null; turns: HistoryTurn[] } {
  const s = one<SessionRow>(
    `SELECT * FROM assistant_sessions WHERE user_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1`,
    userId,
  );
  if (!s || Date.now() - new Date(s.updated_at).getTime() >= SESSION_IDLE_MS) return { session: null, turns: [] };
  const turns = many<AssistantTurnRow>(
    'SELECT * FROM assistant_turns WHERE session_id = ? ORDER BY id DESC LIMIT ?',
    s.id,
    limit,
  )
    .reverse()
    // role is written by this module and is only ever 'user' or 'assistant'.
    .map(t => ({
      ...t,
      role: t.role === 'user' ? ('user' as const) : ('assistant' as const),
      actions: parseJson<ExecutedAction[]>(t.actions, []),
    }));
  return { session: s, turns };
}

// ---------- drafts: the step before a task exists ----------
//
// "Generate with AI" does not create a task: it records a draft that an agent
// writes, which waits in the Drafting part of the Plan column until a human
// confirms it into Backlog. A task asked for by voice a minute ago is therefore
// usually a draft, not a task, and saying "I cannot find it" would be wrong.

const draftTitle = (d: AiDraft): string =>
  String(d.draft?.title || d.input?.title || String(d.input?.description ?? '').split('\n')[0] || 'New ticket').trim();

// Never lets a draft lookup break a turn: the snapshot is best-effort context.
function draftsOf(projectId: number): AiDraft[] {
  try {
    return listDrafts(projectId);
  } catch {
    return [];
  }
}

function draftFor(user: ActingUser, id: unknown): AiDraft {
  const draftId = Number(id);
  const row = one<Pick<TaskDraftRow, 'project_id'>>('SELECT project_id FROM task_drafts WHERE id = ?', draftId);
  if (!row) throw new HttpError(404, `draft ${draftId} no longer exists; it was confirmed or dismissed`);
  if (!roleIn(user, row.project_id)) throw new HttpError(403, 'you are not a member of that project');
  const draft = draftsOf(row.project_id).find(d => d.id === draftId);
  if (!draft) throw new HttpError(404, `draft ${draftId} no longer exists`);
  return draft;
}

// Which draft an action means: the one it named, or failing that the one open in
// front of them. Null when neither exists.
function draftTarget(ctx: Context, a: { draft_id?: unknown }): number | null {
  const named = a.draft_id === undefined || a.draft_id === null || a.draft_id === '' ? null : Number(a.draft_id);
  if (named !== null && !Number.isFinite(named)) throw new HttpError(400, 'which draft?');
  return named ?? ctx.draft?.id ?? null;
}

// The projects a search may look through: the one asked for, or every project
// this person can see.
function searchableProjects(user: ActingUser, projectId: number | null | undefined): number[] {
  if (projectId) return roleIn(user, Number(projectId)) ? [Number(projectId)] : [];
  return many<Pick<ProjectRow, 'id'>>('SELECT id FROM projects ORDER BY id')
    .map(p => p.id)
    .filter(id => roleIn(user, id));
}

function searchDrafts(user: ActingUser, projectId: number | null | undefined, text: string): AiDraft[] {
  const hit = (d: AiDraft) =>
    `${draftTitle(d)}\n${d.draft?.description ?? ''}\n${d.input?.description ?? ''}`.toLowerCase().includes(text);
  return searchableProjects(user, projectId).flatMap(pid => draftsOf(pid).filter(hit));
}

// Where a draft has got to, in words worth saying out loud.
const DRAFT_STATE: Record<string, string> = {
  running: 'being written right now',
  ready: 'written and waiting for a human to confirm it into Backlog',
  error: 'failed while it was being written',
};
const draftState = (status: string) => DRAFT_STATE[status] ?? status;

const draftLine = (d: AiDraft): string =>
  `- draft ${d.id} "${truncate(draftTitle(d), 80)}" - in the Drafting step in Plan, ${draftState(d.status)} (project #${d.project_id}); not on the board yet, so it has no task number`;

// ---------- whiteboards: the Plan page's sessions ----------

// Never lets a whiteboard lookup break a turn: the snapshot is best-effort context.
function whiteboardsOf(projectId: number): WhiteboardRef[] {
  try {
    return listWhiteboards(projectId).slice(0, MAX_WHITEBOARDS_IN_SNAPSHOT);
  } catch {
    return [];
  }
}

function whiteboardFor(user: ActingUser, id: unknown): WhiteboardRef {
  const sessionId = Number(id);
  const s = one<WhiteboardRef>(
    'SELECT id, project_id, name, status, updated_at FROM plan_sessions WHERE id = ?',
    sessionId,
  );
  if (!s) throw new HttpError(404, `whiteboard ${sessionId} no longer exists`);
  if (!roleIn(user, s.project_id)) throw new HttpError(403, 'you are not a member of that project');
  return s;
}

// Which whiteboard an action means: the one it named, or failing that the one
// open in front of them. Null when neither exists.
function whiteboardTarget(ctx: Context, a: { whiteboard_id?: unknown }): number | null {
  const named =
    a.whiteboard_id === undefined || a.whiteboard_id === null || a.whiteboard_id === ''
      ? null
      : Number(a.whiteboard_id);
  if (named !== null && !Number.isFinite(named)) throw new HttpError(400, 'which whiteboard?');
  return named ?? ctx.whiteboard_id ?? null;
}

// ---------- snapshot: what the app knows, compactly ----------

function snapshot(user: TurnUser, ctx: Context): string {
  const projects = many<Pick<ProjectRow, 'id' | 'name' | 'prefix'>>(
    user.role === 'member'
      ? `SELECT p.id, p.name, p.prefix FROM projects p JOIN project_members m ON m.project_id = p.id AND m.user_id = ? ORDER BY p.name`
      : `SELECT id, name, prefix FROM projects ORDER BY name`,
    ...(user.role === 'member' ? [user.id] : []),
  );
  const lines: string[] = [];
  lines.push(`Projects: ${projects.map(p => `#${p.id} "${p.name}"`).join(', ') || '(none)'}`);
  const where = ctx.path ? `They are on ${ctx.path}` : 'Location unknown';
  const projectId = ctx.project_id ?? null;
  const project = projectId ? projects.find(p => p.id === projectId) : null;
  const numberById = project ? taskNumberMap(project.id) : null;
  const taskRef = (taskId: number) =>
    displayId(project!.prefix, numberById!.get(taskId) ?? taskNumber(project!.id, taskId));
  lines.push(
    `${where}${project ? `, in project #${project.id} "${project.name}"` : ''}${ctx.task_id ? `, with task ${project ? taskRef(ctx.task_id) : `#${ctx.task_id}`} open` : ''}.`,
  );
  if (ctx.clickables?.length)
    lines.push(
      `On screen right now, pressable with click (exact labels): ${ctx.clickables.map(c => `"${c}"`).join(', ')}`,
    );
  if (ctx.scrollables?.length)
    lines.push(
      `Scrollable with scroll, in the order they sit on screen (the first is the main list of this view, and what a plain "scroll down" means): ${ctx.scrollables.map(s => `"${s}"`).join(', ')}`,
    );
  if (ctx.draft) {
    lines.push(
      ctx.draft.id
        ? `The New Task dialog is open in front of them on draft ${ctx.draft.id}, waiting to be confirmed or thrown away. "This ticket" and "it" mean that draft.`
        : 'The New Task dialog is open in front of them with a ticket they are writing themselves. It has not been drafted or saved anywhere, so only discard_draft can act on it.',
    );
  }
  if (ctx.whiteboard_id)
    lines.push(
      `Whiteboard ${ctx.whiteboard_id} is open in front of them on the Plan page. "This whiteboard" and, while they are on that page, "it" mean that one.`,
    );

  if (project) {
    const tasks = many<
      Pick<TaskRow, 'id' | 'title' | 'status' | 'priority' | 'assignee_id'> & { assignee: string | null }
    >(
      `SELECT t.id, t.title, t.status, t.priority, t.assignee_id, u.name AS assignee FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id
       WHERE t.project_id = ? AND t.parent_id IS NULL ORDER BY CASE t.status WHEN 'done' THEN 1 ELSE 0 END, t.updated_at DESC, t.id DESC LIMIT ?`,
      project.id,
      MAX_TASKS_IN_SNAPSHOT,
    );
    lines.push(`Tasks in "${project.name}" (number, status, priority, title, assignee):`);
    for (const t of tasks)
      lines.push(
        `- ${taskRef(t.id)} [${t.status}] ${t.priority} "${truncate(t.title, 90)}"${t.assignee ? ` @${t.assignee}` : ''}`,
      );
    const drafts = draftsOf(project.id);
    if (drafts.length) {
      lines.push(
        'Drafting in Plan ("Generate with AI" tickets: not tasks yet, no number, they become tasks in Backlog once a human confirms them):',
      );
      for (const d of drafts) lines.push(`- draft ${d.id} [${draftState(d.status)}] "${truncate(draftTitle(d), 90)}"`);
    }
    const boards = whiteboardsOf(project.id);
    if (boards.length) {
      lines.push('Whiteboards in Plan (thinking sessions with Friday, most recent first; not tasks):');
      for (const b of boards) lines.push(`- whiteboard ${b.id} [${b.status}] "${truncate(b.name, 90)}"`);
    }
    // A question the counter agent is deciding on an Autopilot task (a
    // decisions row still 'pending', services/runner/autopilot.ts) is not yet
    // anyone's to answer, so it is left off this list until the agent parks it.
    const waiting = many<Pick<QuestionRow, 'id' | 'task_id' | 'kind' | 'question' | 'options'> & { title: string }>(
      `SELECT q.id, q.task_id, q.kind, q.question, q.options, t.title FROM questions q JOIN tasks t ON t.id = q.task_id
       WHERE t.project_id = ? AND ${runner.OPEN_QUESTION_SQL}
         AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.question_id = q.id AND d.verdict = 'pending')
       ORDER BY q.id`,
      project.id,
    );
    if (waiting.length) {
      lines.push('Questions waiting for a human (question id, task, options):');
      for (const q of waiting)
        lines.push(
          `- q${q.id} on ${taskRef(q.task_id)} "${truncate(q.title, 50)}": ${truncate(q.question, 220)} options: ${parseJson<string[]>(q.options, []).join(' | ')}`,
        );
    }
    const runs = many<Pick<RunRow, 'id' | 'task_id' | 'status' | 'stage_index' | 'stages' | 'workflow_name'>>(
      `SELECT r.id, r.task_id, r.status, r.stage_index, r.stages, r.workflow_name FROM runs r WHERE r.project_id = ? AND r.status IN ('running','waiting')`,
      project.id,
    );
    if (runs.length) {
      lines.push('Active runs:');
      for (const r of runs) {
        const st = parseJson<StageState[]>(r.stages, [])[r.stage_index];
        lines.push(
          `- run ${r.id} on ${taskRef(r.task_id)} [${r.status}] stage "${st?.title ?? '?'}" (${r.workflow_name})`,
        );
      }
    }
    const members = many<Pick<UserRow, 'id' | 'name'>>(
      `SELECT u.id, u.name FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = ?`,
      project.id,
    );
    if (members.length) lines.push(`Members: ${members.map(m => `#${m.id} ${m.name}`).join(', ')}`);
    const labels = many<Pick<LabelRow, 'id' | 'name'>>('SELECT id, name FROM labels WHERE project_id = ?', project.id);
    if (labels.length) lines.push(`Labels: ${labels.map(l => `#${l.id} ${l.name}`).join(', ')}`);
    const workflows = many<Pick<WorkflowRow, 'id' | 'name'>>(
      'SELECT id, name FROM workflows WHERE project_id = ? ORDER BY name',
      project.id,
    );
    if (workflows.length) {
      // Marked so the model knows which one start_task picks when a task names none.
      const defaultId = defaultWorkflowId(project.id);
      lines.push(
        `Workflows: ${workflows.map(w => `#${w.id} ${w.name}${w.id === defaultId ? ' (default)' : ''}`).join(', ')}`,
      );
    }
  } else {
    // No project open, so there is no board to list. A line each instead, which is
    // enough to answer "how is X going" outright and to aim a query at the rest.
    if (projects.length) {
      lines.push('Every project you can read, with what is on its board:');
      for (const p of projects) lines.push(projectSummary(p));
    }
    // Membership is the wall here too: a question on a project this person is not
    // in is none of their business, however the snapshot is assembled.
    const waiting = many<
      Pick<QuestionRow, 'id' | 'task_id' | 'question'> & {
        title: string;
        project_id: number;
        project_prefix: string | null;
      }
    >(
      `SELECT q.id, q.task_id, q.question, t.title, t.project_id, p.prefix AS project_prefix FROM questions q JOIN tasks t ON t.id = q.task_id JOIN projects p ON p.id = t.project_id
       WHERE ${runner.OPEN_QUESTION_SQL}
         AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.question_id = q.id AND d.verdict = 'pending')
       ORDER BY q.id`,
    )
      .filter(q => roleIn(user, q.project_id))
      .slice(0, 10);
    if (waiting.length) {
      lines.push('Questions waiting for a human across projects:');
      for (const q of waiting)
        lines.push(
          `- q${q.id} on ${displayId(q.project_prefix, taskNumber(q.project_id, q.task_id))} "${truncate(q.title, 50)}" (project #${q.project_id}): ${truncate(q.question, 160)}`,
        );
    }
  }
  lines.push(
    ctx.can_see_screen
      ? 'Screen: you can see what is on their screen by taking a screenshot with look_at_screen.'
      : 'Screen: you cannot see their screen (that needs the desktop app; they are in a browser tab).',
  );
  lines.push(jobsSnapshot(user));
  const proposed = skills.proposals(user.id).slice(0, 3);
  if (proposed.length)
    lines.push(
      'Skill proposals: ' +
        proposed
          .map(p => `#${p.version.id} "${p.skill.name}" (${p.is_new ? 'new' : `revision of skill #${p.skill.id}`})`)
          .join('; '),
    );
  const goalsLine = goals.goalsLine(user.id);
  if (goalsLine) lines.push(goalsLine);
  return lines.join('\n');
}

// ---------- prompt ----------

function catalogue(): string {
  return [
    '## Actions you can take',
    '- task_id is the number after the dash in a task\'s id as shown in the snapshot ("FRI-2" is task_id 2), scoped to the project currently open; it is never a task\'s internal id, and never the prefix.',
    'navigate {"to":"dashboard"|"whiteboard"|"tasks"|"chat"|"workflows"|"memory"|"settings"|"system_settings","project_id"?:n}  - move the screen. Project pages need a project_id (default: the current project).',
    'open_task {"task_id":n}  - open a task on screen.',
    'open_draft {"draft_id":n}  - open Plan, where a ticket that is still drafting is waiting to be confirmed.',
    'click {"label":"..."}  - press something on the screen that has no action of its own: a menu item, a tab, a button. Only the labels listed under "On screen right now" work, and only on the screen they were read from; say the label as written. Pressing something that opens a menu is fine - the item inside it is on the next turn\'s list.',
    'scroll {"direction":"down"|"up"|"top"|"bottom","target"?:"...","amount"?:"page"|"bit"}  - move a part of the screen, as their mouse wheel would. Only the names listed under "Scrollable with scroll" work; leave target out for the first of them, which is the main list of the view they are on. down and up move by a screenful, or a third of one with amount "bit" ("scroll down a bit"); top and bottom jump to the end. Use it when they want to see more of a list, not to reach something you can already act on by name.',
    'create_task {"title":"...","description"?:"a short note of intent, not a full spec","priority"?:"P0|P1|P2|P3","project_id"?:n,"label_ids"?:[n]}  - starts the same Generate with AI draft the New Task dialog uses; do not write the full spec yourself, that is the drafting agent\'s job. It lands in Plan for review, not straight on the board.',
    'confirm_draft {"draft_id"?:n}  - put a ticket that has finished drafting on the board in Backlog, exactly as pressing Create on it would. Only for a draft that is written and waiting; leave draft_id out for the one open on their screen.',
    'discard_draft {"draft_id"?:n}  - throw a drafting ticket away and close it, exactly as pressing its X would: nothing is saved and no task is created. Leave draft_id out for the one open on their screen. Only when they plainly asked for that ticket to go.',
    'update_task {"task_id":n,"status"?:"backlog|ready|review|done","priority"?:"P0..P3","title"?:"...","assignee_id"?:n|null,"due_date"?:"YYYY-MM-DD"|null,"description"?:"..."}  - "move to ready" is status. Running and waiting are Friday\'s; a task with an active run cannot be moved by hand.',
    'start_task {"task_id":n}  - start the task with its own workflow, or Dynamic (no predefined stages) when it has none.',
    'stop_run {"task_id":n}  - stop the active run on a task.',
    'answer_question {"question_id":n,"answer":"exact option text or free text"}  - answer a question Friday asked on a task.',
    'add_comment {"task_id":n,"body":"..."}',
    'approve_task {"task_id":n}  - mark a reviewed task done. Ask first unless the person clearly said to approve.',
    'reopen_task {"task_id":n}  - send a reviewed task back to ready.',
    'delete_task {"task_id":n}  - only after an explicit confirmation in this conversation.',
    'stop_all {"project_id"?:n}  - stop every run in a project; only after an explicit confirmation.',
    'start_whiteboard {"idea":"...","project_id"?:n}  - start a new whiteboard session from an idea and open it.',
    'delete_whiteboard {"whiteboard_id"?:n}  - delete a whiteboard session and everything in it, exactly as pressing its Delete would. Leave whiteboard_id out for the one open on their screen. Only after an explicit confirmation in this conversation.',
    'query {"what":"...","task_id"?:n|"FRI-7","project_id"?:n|"a project name"|"all","run_id"?:n,"whiteboard_id"?:n,"tier"?:"project"|"system"|"global"|"assistant","text"?:"..."}  - look something up. You get the result and reply again in the same turn.',
    '  Looking things up is NOT limited to the screen: every project this person is a member of can be read, done tasks and finished runs included. Name the project by id, name or prefix, or name a task from another project the way the app writes it ("FRI-7"); leave both out for the one they are looking at. A bare task_id number always means the project on screen.',
    '  what: "task" one task with its spec, subtasks, latest run and recent comments | "history" everything that has happened on a task (every run, question, comment and activity entry) | "run" one run stage by stage, by run_id or the latest on a task_id | "waiting" every question waiting on a human, across projects | "board" a project\'s columns and what is moving, or every project\'s with project_id "all" | "runs" a project\'s active runs, or every project\'s with project_id "all" | "projects" every project they can read, with its counts | "search" tasks, drafting tickets and whiteboards by words, with project_id "all" to look everywhere | "whiteboard" a whiteboard\'s discussion and its plan documents, or the list of them | "memory" what Friday has learned, by tier | "workflows" a project\'s workflows and their stages, or every project\'s with project_id "all" | "repos" a project\'s repositories and branches, or every project\'s with project_id "all" | "goals" every goal they have set, done ones included, with its status | "skills" the procedures Friday has learned, with version, use counts and description.',
    '  For board, runs, workflows and repos, project_id "all" (or "every"/"everything") means every project they can read, and you get one answer per project back; leaving project_id out when none is open on screen means the same thing, since there is nothing else it could be about.',
    '  query only ever reads: no lookup changes anything, and none of them returns API keys, tokens or passwords. To change something, use the actions above - and those still act on the project they have open.',
    '- remember {"text":"...","kind":"fact|preference|episode|relationship"} : keep something they told you to remember, in their words.',
    '- forget {"memory_id":N} : drop a memory they named (query memory tier assistant lists them with ids).',
    '- set_goal {"title":"...","priority"?:1-4,"deadline"?:"YYYY-MM-DD","next_action"?:"..."} : start tracking something they are working toward over days (1 is most urgent, 2 is the default).',
    '- update_goal {"goal_id":N,"next_action"?:"...","status"?:"active|paused|done","notes"?:"...","title"?:"...","priority"?:1-4,"deadline"?:"YYYY-MM-DD"} : change a goal named in the snapshot Goals line.',
    '- finish_goal {"goal_id":N} : a goal is done.',
    'operate {"goal":"..."}  - hand a goal to the operator, which can see the screen, click, type, open apps and files, and run commands on this machine. Use for anything outside this app. One job at a time.',
    'confirm_action {"confirmation_id":N}  - allow the step a waiting job asked about (the snapshot names it).',
    'deny_action {"confirmation_id":N}  - refuse that step; the job looks for another way or finishes.',
    'stop_job {}  - stop the running job now.',
    'accept_skill {"version_id":N}  - keep a procedure the operator proposed after a job (the snapshot Skill proposals line names it).',
    'reject_skill {"version_id":N}  - drop that proposed procedure.',
    'query {"what":"jobs"} / {"what":"job","job_id":N}  - what the operator did, job by job or step by step.',
    'look_at_screen {}  - take a screenshot of their screen and look at it. Use it when what they said is about what they are looking at ("what is this", "what am I looking at", "what do I do here", "why is this red") or when you plainly cannot answer without seeing it. You get the screenshot and reply again in the same turn. Only when the snapshot says you can see their screen.',
  ].join('\n');
}

function firstPrompt(user: Pick<TurnUser, 'name'>, ctx: Context, snap: string, text: string, habitsText = ''): string {
  return [
    `You are Friday, the voice and keyboard assistant inside the Friday AI Workplace app, talking with ${user.name}. Everything they can do by clicking, you can do by acting. Be quick, warm and brief: they are often speaking to you, and every word you say is read out loud.`,
    [
      '## How to behave',
      '- Act, then say what you did in one short sentence. Do not narrate options, do not ask for permission for ordinary things (create, move, open, start, comment, answer).',
      '- Resolve references from the snapshot: "the login task" is the task whose title matches best; "it" is the task last mentioned or open on screen. If two tasks match about equally, ask which, in one line with both titles.',
      '- When something is genuinely missing (which project, which of two tasks), ask one short question and take no action yet.',
      '- Destructive or costly things (approve, delete, stop all, reopen) need the person to have said so clearly; if they did not, ask "Approve #12?" and act on their yes.',
      '- "Read me X" or "what is waiting on me": use query when the snapshot is not enough, then answer in a few spoken sentences, most important first. Never read ids or markdown syntax aloud; say titles.',
      "- What you can read is not what is on screen. Any project this person belongs to can be looked up: another project's board, a task in it by its written id, a task's whole history, a finished run stage by stage, a whiteboard's discussion and its documents, the memory, the workflows, the repositories. So when they ask about something elsewhere, look it up and answer it; never say you can only see the page they are on. If you cannot tell which project they mean, ask, or use query projects first.",
      '- Keep `say` under 25 words unless you are reading something out. Plain sentences, no lists, no markdown, no emoji.',
      '- What you say is spoken aloud sentence by sentence as you write it, before the rest of the reply exists: put the answer in the first sentence, never a lead-in like "Let me check" or "Sure".',
      '- done is about THEM leaving, never about work finishing: set done true only when what they said is itself a goodbye ("that\'s all", "thanks Friday", "bye") with nothing else to do, and then say a two-word goodbye. After answering a question or finishing an action, done is false; they may have more to say.',
      '- If you cannot do something, say so plainly and suggest the nearest thing you can do.',
      '- On your own, unprompted, you announce exactly three things when they happen while this person is in a voice conversation or standing by: a ticket they asked you to draft finishing ("The ticket \'Fix the login bug\' is ready in Plan."), a run asking them a question ("Run #12 needs an answer: which environment?"), and a run they started in this conversation ending ("Run #12 for \'Fix the login bug\' is done."). Promise nothing else: for any other standing instruction ("let me know when...", "keep an eye on...", "remind me...") say plainly "I cannot watch that, ask me again later" and take no action.',
      '- How a task comes to exist: asking for one (here or with Generate with AI) starts a draft, an agent writes the ticket, it waits in the Drafting part of the Plan column, and it only becomes a real task with a number when a human confirms it into Backlog. So a ticket asked for recently is usually still a draft. Before saying a task does not exist, look at the drafting list in the snapshot and use query search; if it is drafting, say so ("that one is still drafting in Plan") and offer to open it. Never report a drafting ticket as missing.',
      '- A drafting ticket is theirs to keep or bin by voice: confirm_draft puts a finished one in Backlog, discard_draft throws one away. Discarding is immediate and cannot be undone, so do it only when they plainly meant that ticket to go ("discard this", "close it", "cancel this ticket", "bin it"). If what they said was about anything else, or you are not sure which ticket they meant, ask instead - never discard on a guess.',
      '- A whiteboard is a thinking session in Plan, listed in the snapshot by name. delete_whiteboard throws one away with its plan and its whole discussion, and it cannot be undone, so never delete on a guess: ask "Delete the whiteboard \'X\'?" first and act on their yes. Leave whiteboard_id out for the one open on their screen; if none is open and they did not name one clearly enough to match the list, ask which.',
      '- The screen: when they ask about what is in front of them rather than about the data you already have, take a look with look_at_screen instead of guessing. Describe what matters and what they can do next in a sentence or two, and never read the screen out pixel by pixel. You can only look; you cannot click.',
      "- Prefer the action that does the thing (update_task, start_task, navigate) over click; click is for what only exists on screen. If what they want is not on the current screen's list, navigate there, say you have, and press it when they ask again.",
      '- What they say may be transcribed speech: expect Indian-accented English, Hindi, or Hinglish (Hindi and English mixed, in Latin or Devanagari script), and mishearings of names. Understand it as meant, match task titles loosely, and reply in plain English unless they clearly want Hindi.',
      '- Anything that needs the computer itself - an app, a file, a folder, a browser, the screen, a setting, or more than one step - is an operate action with the goal in their own words, and the whole reply is "On it." or similar. Never use operate for what the actions below already do (tasks, runs, pages, questions).',
      '- While a job is waiting for an answer, "yes", "go ahead", "do it" means confirm_action for that confirmation, and "no", "leave it", "don\'t" means deny_action. "stop" while a job is running means stop_job.',
      '- When they ask what happened or how it went, use query jobs or query job before answering.',
      '- A goal is something they are working toward over days, not a task on the board: "I want to ship the invoices feature this week" is set_goal; "next I need to write the migration" is update_goal with next_action; "that\'s done" about a goal is finish_goal.',
      '- When a job ends with a proposed skill (the snapshot names it), "yes, remember how to do that" is accept_skill and "no" is reject_skill.',
      '- When they say "remember that ..." use remember with their words; when they ask what you remember, use query memory with tier "assistant".',
      '- Corrections: when what they say corrects your previous turn ("no, the other one", "I said P1", "not that project", "I meant the login task"), fix it (undo or redo the action) AND report it in the correction field, so Friday learns their way of speaking.',
    ].join('\n'),
    habitsText,
    catalogue(),
    [
      '## Output (mandatory)',
      'Write what they should hear FIRST, as plain prose on its own lines, and nothing else before it: no preamble, no "let me check", no markdown, no lists. Those sentences are read out loud the moment they are written, sentence by sentence, so the first one has to stand on its own and be true by the time you have written it.',
      `Then, as the LAST line of the reply, a single line of raw JSON, no code fence: ${MARKER} {"say":"...","actions":[{"type":"create_task","title":"..."}],"done":false}`,
      '- say repeats those spoken sentences word for word. It is what is stored and what is spoken if the prose above never reached them, so the two must not disagree.',
      '- actions: in the order to run them; an empty list when you only answer or ask. Each action is an object with "type" plus that action\'s fields.',
      '- If you use query or look_at_screen, write NO prose at all in that reply - only the marker line. Those replies are not the answer: the results come back to you immediately as the next message, and the prose belongs to the reply you give then.',
      '- Nothing after the marker line is read out; the marker itself is never spoken.',
      '- correction: only when this message corrected your previous turn: {"meant":"what they actually meant, in one line","said":"the phrase that was misunderstood"}. Omit it otherwise.',
    ].join('\n'),
    `## Snapshot of the app right now\n${snap}`,
    `## ${user.name} says\n${text}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

const laterPrompt = (user: Pick<TurnUser, 'name'>, snap: string, text: string, habitsText = ''): string =>
  `[Snapshot now]\n${snap}\n\n${habitsText ? `[Updated] ${habitsText}\n\n` : ''}[Reminder: act, keep say under 25 words, put the answer in the first sentence since it is spoken aloud as you write it, write the spoken prose first and end with the ${MARKER} line, whose say repeats that prose. No prose at all in a reply that only queries or looks at the screen.]\n\n${user.name} says: ${text}`;

// Like the snapshot, the habits block is resent to a warm process only when it changed.
const lastHabits = new Map<string, string>();
function habitsFor(key: string, text: string): string {
  if (lastHabits.get(key) === text) return '';
  lastHabits.set(key, text);
  return text;
}

// What the brain already knows going into a turn: the habits it has learned and
// the memories that match what was just said, each under its own heading.
const MEMORY_BUDGET = 600;
function standingContext(user: NamedUser, text: string): string {
  return [habits.lessonsBlock(user).text, assistantMemory.recallBlock(user, text, MEMORY_BUDGET).text]
    .filter(Boolean)
    .join('\n\n');
}

// A warm process already holds the last snapshot; resend it only when the app
// changed, which keeps most turns to a few hundred tokens.
const lastSnapshot = new Map<string, string>();
function snapshotFor(key: string, snap: string): string {
  if (lastSnapshot.get(key) === snap) return '(unchanged since your last snapshot)';
  lastSnapshot.set(key, snap);
  return snap;
}

// ---------- streaming the spoken prose ----------
//
// The model writes the sentences to be spoken first and the marker line last
// (step 4.2), so everything before the marker can go to the client as it
// arrives and be spoken while the rest is still being written. Two things must
// never happen: a word of the marker line must never be read out, and nothing
// after it may be either.
//
// The marker arrives a few characters at a time, so the only text that has to
// be held back is a suffix that could still turn into the marker - at most
// twelve characters, rather than a fixed window of forty, which for a first
// sentence like "Two are in review." would hold the whole of it back and cost
// exactly the head start this is for.
export class ProseStream {
  private held = '';
  private stopped = false;

  // The safe prose in this chunk, or '' when there is none yet.
  push(chunk: string): string {
    if (this.stopped || !chunk) return '';
    this.held += chunk;
    const at = this.held.indexOf(MARKER);
    if (at >= 0) {
      const out = this.held.slice(0, at);
      this.held = '';
      this.stopped = true;
      return out;
    }
    // How much of the tail could still be the start of the marker.
    let keep = 0;
    for (let n = Math.min(MARKER.length - 1, this.held.length); n > 0; n--) {
      if (this.held.endsWith(MARKER.slice(0, n))) {
        keep = n;
        break;
      }
    }
    const out = this.held.slice(0, this.held.length - keep);
    this.held = this.held.slice(this.held.length - keep);
    return out;
  }
}

// ---------- parsing ----------
//
// One schema per kind of action, discriminated by `type` and carrying the fields
// the catalogue above tells the brain to send. Every field stays `unknown`: it
// is JSON a model wrote, and it is read where it is used with the same
// String()/Number() coercion as before, so nothing here can fail to parse and a
// malformed field is still refused by the branch that runs it, with the same
// 400. An action whose type Friday does not know survives parsing as well, so
// it is reported by name rather than quietly dropped.

const field = z.unknown().optional();

const navigateAction = z.object({ type: z.literal('navigate'), to: field, project_id: field });
const clickAction = z.object({ type: z.literal('click'), label: field });
const scrollAction = z.object({
  type: z.literal('scroll'),
  direction: field,
  target: field,
  amount: field,
});
const openTaskAction = z.object({ type: z.literal('open_task'), task_id: field });
const openDraftAction = z.object({ type: z.literal('open_draft'), draft_id: field });
const lookAtScreenAction = z.object({ type: z.literal('look_at_screen') });
const createTaskAction = z.object({
  type: z.literal('create_task'),
  project_id: field,
  title: field,
  description: field,
  priority: field,
  label_ids: field,
});
const confirmDraftAction = z.object({ type: z.literal('confirm_draft'), draft_id: field });
const discardDraftAction = z.object({ type: z.literal('discard_draft'), draft_id: field });
const updateTaskAction = z.object({
  type: z.literal('update_task'),
  task_id: field,
  title: field,
  description: field,
  priority: field,
  assignee_id: field,
  due_date: field,
  status: field,
});
const startTaskAction = z.object({ type: z.literal('start_task'), task_id: field });
const stopRunAction = z.object({ type: z.literal('stop_run'), task_id: field });
const answerQuestionAction = z.object({
  type: z.literal('answer_question'),
  question_id: field,
  answer: field,
});
const addCommentAction = z.object({ type: z.literal('add_comment'), task_id: field, body: field });
const approveTaskAction = z.object({ type: z.literal('approve_task'), task_id: field });
const reopenTaskAction = z.object({ type: z.literal('reopen_task'), task_id: field });
const deleteTaskAction = z.object({ type: z.literal('delete_task'), task_id: field });
const stopAllAction = z.object({ type: z.literal('stop_all'), project_id: field });
const startWhiteboardAction = z.object({ type: z.literal('start_whiteboard'), project_id: field, idea: field });
const deleteWhiteboardAction = z.object({ type: z.literal('delete_whiteboard'), whiteboard_id: field });
const queryAction = z.object({
  type: z.literal('query'),
  what: field,
  task_id: field,
  project_id: field,
  run_id: field,
  whiteboard_id: field,
  tier: field,
  text: field,
  job_id: field,
});
const rememberAction = z.object({ type: z.literal('remember'), text: field, kind: field });
const forgetAction = z.object({ type: z.literal('forget'), memory_id: field });
const setGoalAction = z.object({
  type: z.literal('set_goal'),
  title: field,
  priority: field,
  deadline: field,
  next_action: field,
});
const updateGoalAction = z.object({
  type: z.literal('update_goal'),
  goal_id: field,
  next_action: field,
  status: field,
  notes: field,
  title: field,
  priority: field,
  deadline: field,
});
const finishGoalAction = z.object({ type: z.literal('finish_goal'), goal_id: field });
const acceptSkillAction = z.object({ type: z.literal('accept_skill'), version_id: field });
const rejectSkillAction = z.object({ type: z.literal('reject_skill'), version_id: field });
const operateAction = z.object({ type: z.literal('operate'), goal: field, project_id: field });
const confirmActionAction = z.object({ type: z.literal('confirm_action'), confirmation_id: field });
const denyActionAction = z.object({ type: z.literal('deny_action'), confirmation_id: field });
const stopJobAction = z.object({ type: z.literal('stop_job'), job_id: field });

const actionSchema = z.discriminatedUnion('type', [
  navigateAction,
  clickAction,
  scrollAction,
  openTaskAction,
  openDraftAction,
  lookAtScreenAction,
  createTaskAction,
  confirmDraftAction,
  discardDraftAction,
  updateTaskAction,
  startTaskAction,
  stopRunAction,
  answerQuestionAction,
  addCommentAction,
  approveTaskAction,
  reopenTaskAction,
  deleteTaskAction,
  stopAllAction,
  startWhiteboardAction,
  deleteWhiteboardAction,
  rememberAction,
  forgetAction,
  setGoalAction,
  updateGoalAction,
  finishGoalAction,
  acceptSkillAction,
  rejectSkillAction,
  operateAction,
  confirmActionAction,
  denyActionAction,
  stopJobAction,
  queryAction,
]);

export type KnownAction = z.infer<typeof actionSchema>;
export type QueryAction = z.infer<typeof queryAction>;

// Something the brain asked for that is not an action Friday has: kept under its
// own name so the executor refuses it by name, as it always did.
export interface UnknownAction {
  type: string;
  unrecognised: true;
}

export type Action = KnownAction | UnknownAction;

// A lookup, which is the one action whose result is fed back into the same turn.
const isQuery = (a: Action): a is QueryAction => !('unrecognised' in a) && a.type === 'query';

// One action as it arrived. Null when there is nothing to run at all - not an
// object, or nothing to name it by - which is exactly what the old filter threw
// away before anything looked at it.
function parseAction(raw: unknown): Action | null {
  const type = asRecord(raw).type;
  if (typeof type !== 'string') return null;
  const parsed = actionSchema.safeParse(raw);
  return parsed.success ? parsed.data : { type, unrecognised: true };
}

// The correction field: what they actually meant, when this turn put Friday
// right. Anything without a `meant` to learn from is no correction.
function parseCorrection(raw: unknown): { meant: string; said: string } | null {
  const c = asRecord(raw);
  const meant = asText(c.meant).trim();
  return meant ? { meant, said: asText(c.said).trim() } : null;
}

interface Parsed {
  say: string;
  actions: Action[];
  done: boolean;
  correction: { meant: string; said: string } | null;
}

export function parseReply(text: string | undefined): Parsed {
  const marker = parseMarker(text, MARKER);
  if (!marker) {
    // No marker: speak whatever the model wrote, act on nothing.
    const plain = asText(text).trim();
    return {
      say: plain ? truncate(plain, 400) : 'Sorry, I did not catch that.',
      actions: [],
      done: false,
      correction: null,
    };
  }
  const p = asRecord(marker);
  const raw: unknown[] = Array.isArray(p.actions) ? p.actions : [];
  const actions = raw
    .map(parseAction)
    .filter((a): a is Action => a !== null)
    .slice(0, 8);
  const correction = parseCorrection(p.correction);
  return {
    say: asText(p.say).trim() || (actions.length ? 'Done.' : 'Okay.'),
    actions,
    done: p.done === true,
    correction,
  };
}

// ---------- executing actions ----------

const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
const MANUAL = ['backlog', 'ready', 'review', 'done'];

// A priority the model named, or null for anything that is not one of ours.
const asPriority = (v: unknown): string | null => {
  const p = asText(v);
  return PRIORITIES.includes(p) ? p : null;
};

const pagePath: Record<string, (pid: number | null) => string | null> = {
  dashboard: () => '/',
  system_settings: () => '/settings',
  whiteboard: pid => (pid ? `/projects/${pid}/plan` : null),
  tasks: pid => (pid ? `/projects/${pid}/board` : null),
  board: pid => (pid ? `/projects/${pid}/board` : null),
  chat: pid => (pid ? `/projects/${pid}/chat` : null),
  workflows: pid => (pid ? `/projects/${pid}/workflows` : null),
  memory: pid => (pid ? `/projects/${pid}/memory` : null),
  settings: pid => (pid ? `/projects/${pid}/settings` : null),
};

function taskFor(user: ActingUser, id: unknown): TaskRow {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', Number(id));
  if (!task) throw new HttpError(404, `task #${stringify(id)} does not exist`);
  if (!roleIn(user, task.project_id)) throw new HttpError(403, 'you are not a member of that project');
  return task;
}

// The model is never shown a task's raw, globally-shared id (see taskRef in
// snapshot) - only its display number scoped to the project it is looking at, e.g.
// "FRI-2" is task_id 2. Translate that number back to the real row before any
// lookup. A task_id read off another table instead (like a question's task_id)
// is already the raw id and must not go through here.
function resolveTaskNumber(pid: number | null | undefined, num: unknown): number {
  const n = Number(num);
  const id = pid && Number.isInteger(n) && n > 0 ? taskIdByNumber(pid, n) : null;
  if (!id) throw new HttpError(404, `task #${stringify(num)} does not exist`);
  return id;
}

function projectFor(user: ActingUser, id: unknown, ctx: Context): ProjectRow {
  const pid = Number(id ?? ctx.project_id);
  if (!pid) throw new HttpError(400, 'which project?');
  const p = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', pid);
  if (!p || !roleIn(user, p.id)) throw new HttpError(404, `project #${pid} is not available to you`);
  return p;
}

// Tasks share one global id across every project; speak and label them by their
// project-scoped, prefixed number (e.g. "FRI-2") instead, matching the board and the
// rest of the app (see the comment on taskNumberMap in routes/tasks.ts).
type TaskRef = Pick<TaskRow, 'id' | 'project_id' | 'title'>;
const taskDisplayId = (t: Pick<TaskRow, 'id' | 'project_id'>) =>
  displayId(
    one<Pick<ProjectRow, 'prefix'>>('SELECT prefix FROM projects WHERE id = ?', t.project_id)?.prefix,
    taskNumber(t.project_id, t.id),
  );
const ref = (t: TaskRef) => `${taskDisplayId(t)} ${truncate(t.title, 50)}`;

// Which of the names the browser reported - pressable or scrollable - the brain
// meant. Exact, then a prefix, then a containment, so a label heard as "improve"
// lands on "Improve with AI" but never in front of an exact "Improve". The
// browser matches the same way when it goes looking for the element.
const normLabel = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
export function matchLabel(want: string, on: string[]): string | null {
  const w = normLabel(want);
  if (!w) return null;
  return (
    on.find(c => normLabel(c) === w) ??
    on.find(c => normLabel(c).startsWith(w)) ??
    on.find(c => normLabel(c).includes(w)) ??
    null
  );
}

// Runs one action. Every branch mirrors the matching route's rules so the
// assistant can do nothing a click could not.
// The fields of an update_goal the model actually sent.
function goalPatch(a: Extract<KnownAction, { type: 'update_goal' }>): goals.GoalPatch {
  const status = goals.STATUSES.find(x => x === asText(a.status).toLowerCase());
  if (a.status != null && a.status !== '' && !status) throw new HttpError(400, 'a goal is active, paused or done');
  return {
    ...(a.title != null && { title: asText(a.title) }),
    ...(a.priority != null && a.priority !== '' && { priority: Number(a.priority) }),
    ...(a.deadline != null && { deadline: asText(a.deadline) }),
    ...(a.next_action != null && { next_action: asText(a.next_action) }),
    ...(a.notes != null && { notes: asText(a.notes) }),
    ...(status && { status }),
  };
}

async function execute(
  user: TurnUser,
  action: Action,
  ctx: Context,
  ui: UiAction[],
  sessionId: number | null = null,
): Promise<ExecutedAction> {
  if ('unrecognised' in action) throw new HttpError(400, `unknown action "${action.type}"`);
  const a = action;
  switch (a.type) {
    case 'navigate': {
      const to = asText(a.to);
      const fn = pagePath[to];
      if (!fn) throw new HttpError(400, `unknown page "${to}"`);
      const pid = ['dashboard', 'system_settings'].includes(to) ? null : projectFor(user, a.project_id, ctx).id;
      const p = fn(pid);
      if (!p) throw new HttpError(400, 'that page needs a project');
      ui.push({ type: 'navigate', path: p });
      return { type: a.type, ok: true, label: `Opened ${to.replace('_', ' ')}`, project_id: pid ?? undefined };
    }
    case 'click': {
      const want = asText(a.label).trim();
      if (!want) throw new HttpError(400, 'press what?');
      const on = ctx.clickables ?? [];
      // Only what the browser reported can be pressed: it already left out
      // Friday's own panel, hidden and disabled elements, and destructive
      // labels. So a misheard word cannot reach something that was never there.
      const match = matchLabel(want, on);
      if (match) {
        ui.push({ type: 'click', label: match });
        return { type: a.type, ok: true, label: `Clicked "${truncate(match, 50)}"` };
      }
      // ctx.clickables is what the browser could see before this turn's first
      // action ran; a navigate or open_task earlier in this same list is about
      // to change the screen out from under it, so a label from the page it is
      // going to was never going to be in there. Defer to the browser, which
      // will know the real screen once it has navigated (step 6.3).
      if (ui.some(u => u.type === 'navigate' || u.type === 'open_task')) {
        ui.push({ type: 'click', label: want, deferred: true });
        return { type: a.type, ok: true, label: `Will press "${truncate(want, 50)}" after opening the page` };
      }
      throw new HttpError(
        400,
        on.length
          ? `there is no "${want}" on this screen; what is: ${on
              .slice(0, 10)
              .map(c => `"${c}"`)
              .join(', ')}`
          : 'nothing on this screen can be pressed',
      );
    }
    case 'scroll': {
      // Same shape as click: only a region the browser reported can move, so a
      // misheard word cannot scroll something that was never on screen.
      const on = ctx.scrollables ?? [];
      if (!on.length) throw new HttpError(400, 'nothing on this screen scrolls');
      const direction = asText(a.direction, 'down').toLowerCase();
      if (!isScrollDirection(direction))
        throw new HttpError(400, `scroll which way? "${stringify(a.direction)}" is not one of down, up, top, bottom`);
      const want = asText(a.target).trim();
      // No target named: the main list of the view, which is the first reported.
      const match = want ? matchLabel(want, on) : on[0];
      if (!match)
        throw new HttpError(
          400,
          `there is nothing called "${want}" to scroll; what scrolls: ${on
            .slice(0, 10)
            .map(s => `"${s}"`)
            .join(', ')}`,
        );
      const amount: ScrollAmount = a.amount === 'bit' ? 'bit' : 'page';
      ui.push({ type: 'scroll', label: match, direction, amount });
      const how =
        direction === 'top' ? 'to the top of' : direction === 'bottom' ? 'to the bottom of' : `${direction} in`;
      return { type: a.type, ok: true, label: `Scrolled ${how} "${truncate(match, 40)}"` };
    }
    case 'open_task': {
      const t = taskFor(user, resolveTaskNumber(ctx.project_id, a.task_id));
      ui.push({
        type: 'open_task',
        project_id: t.project_id,
        task_id: t.id,
        path: `/projects/${t.project_id}/board?task=${t.id}`,
      });
      return { type: a.type, ok: true, label: `Opened ${ref(t)}`, task_id: t.id, project_id: t.project_id };
    }
    case 'open_draft': {
      const d = draftFor(user, a.draft_id);
      // Drafts live at the foot of the Plan column on the board, not on a page of their
      // own; naming it in the URL (like open_task's ?task=) lets the board pop its review
      // dialog itself once it has loaded.
      ui.push({ type: 'navigate', path: `/projects/${d.project_id}/board?draft=${d.id}` });
      return {
        type: a.type,
        ok: true,
        label: `Opened Plan, where "${truncate(draftTitle(d), 50)}" is drafting`,
        project_id: d.project_id,
      };
    }
    case 'look_at_screen':
      // Only reached once the screenshot is in hand: say() asks the client for
      // one and runs the turn again before any action is executed.
      if (!ctx.can_see_screen) throw new HttpError(400, 'I can only see your screen in the desktop app');
      return { type: a.type, ok: true, label: 'Looked at the screen' };
    case 'create_task': {
      const p = projectFor(user, a.project_id, ctx);
      const title = asText(a.title).trim();
      if (!title) throw new HttpError(400, 'a task needs a title');
      const labelIds: unknown[] = Array.isArray(a.label_ids) ? a.label_ids : [];
      const started = improve.startDraft(p.id, user.id, {
        title,
        description: asText(a.description),
        priority: asPriority(a.priority) ?? 'P2',
        label_ids: labelIds,
      });
      return {
        type: a.type,
        ok: true,
        label: `Drafting "${truncate(title, 50)}" for review in Plan`,
        project_id: p.id,
        draft_id: typeof started?.id === 'number' ? started.id : undefined,
      };
    }
    case 'confirm_draft': {
      const id = draftTarget(ctx, a);
      if (id === null)
        throw new HttpError(
          400,
          ctx.draft ? 'nothing has been drafted in that dialog yet; there is only what they typed' : 'which draft?',
        );
      const d = draftFor(user, id);
      if (d.status !== 'ready')
        throw new HttpError(400, `that ticket is ${draftState(d.status)}, so it cannot go to Backlog yet`);
      const title = draftTitle(d);
      // The dialog is open on this very draft, so it holds anything typed into it
      // since: press its own Create rather than filing the stored draft behind it.
      if (ctx.draft?.id === d.id) {
        ui.push({ type: 'confirm_draft', draft_id: d.id });
        return {
          type: a.type,
          ok: true,
          label: `Creating "${truncate(title, 50)}" from the open form`,
          project_id: d.project_id,
        };
      }
      // createTask is not typed yet either; the row it hands back is the task it
      // just inserted.
      const t = createTask(
        d.project_id,
        user.id,
        { ...(d.draft ?? d.input ?? {}), title },
        'assistant',
        'improve',
      ) as TaskRef;
      improve.deleteDraft(d.id);
      return { type: a.type, ok: true, label: `Created ${ref(t)} in Backlog`, task_id: t.id, project_id: d.project_id };
    }
    case 'discard_draft': {
      const id = draftTarget(ctx, a);
      // Nothing to delete: the dialog is open on a ticket they are typing themselves,
      // which lives only in their browser. Closing it is what throwing it away means.
      if (id === null) {
        if (!ctx.draft) throw new HttpError(400, 'nothing is being drafted right now');
        ui.push({ type: 'close_draft' });
        return { type: a.type, ok: true, label: 'Closed the ticket; nothing was saved' };
      }
      const d = draftFor(user, id);
      improve.deleteDraft(d.id);
      // Showing this very draft: close the dialog too, or they are left looking at
      // a ticket that no longer exists.
      if (ctx.draft?.id === d.id) ui.push({ type: 'close_draft', draft_id: d.id });
      return {
        type: a.type,
        ok: true,
        label: `Discarded "${truncate(draftTitle(d), 50)}"; nothing was saved`,
        project_id: d.project_id,
      };
    }
    case 'update_task': {
      const t = taskFor(user, resolveTaskNumber(ctx.project_id, a.task_id));
      const patch: Record<string, unknown> = {};
      const bits: string[] = [];
      // Title and description go through spec.record below, not into `patch`: it is
      // the only writer of those two columns.
      const specTitle = a.title !== undefined && stringify(a.title).trim() ? stringify(a.title).trim() : undefined;
      if (specTitle !== undefined) bits.push('renamed');
      const specDescription = a.description !== undefined ? stringify(a.description) : undefined;
      if (specDescription !== undefined) bits.push('spec updated');
      const priority = asPriority(a.priority);
      if (priority) {
        patch.priority = priority;
        bits.push(priority);
      }
      if (a.assignee_id !== undefined) {
        patch.assignee_id = a.assignee_id ? Number(a.assignee_id) : null;
        bits.push(a.assignee_id ? 'assigned' : 'unassigned');
      }
      if (a.due_date !== undefined) {
        const due = asText(a.due_date);
        const dueDate: string | null = /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : null;
        patch.due_date = dueDate;
        bits.push(dueDate ? `due ${dueDate}` : 'due date cleared');
      }
      const wasDone = t.status === 'done';
      if (a.status !== undefined && a.status !== t.status) {
        const to = stringify(a.status);
        if (!MANUAL.includes(to))
          throw new HttpError(400, `"${to}" is managed by Friday; start or stop the run instead`);
        if (!MANUAL.includes(t.status)) throw new HttpError(400, `${ref(t)} has an active run; stop it first`);
        patch.status = to;
        // See tasks.ts PATCH /tasks/:id: a Done task moved elsewhere already ran
        // its command, so hold_run keeps the scheduler from queuing a fresh run.
        if (wasDone) patch.hold_run = 1;
        runner.activity(t.id, user.id, 'status_changed', { from: t.status, to, via: 'assistant' });
        bits.push(`moved to ${to}`);
      }
      if (!Object.keys(patch).length && specTitle === undefined && specDescription === undefined)
        throw new HttpError(400, 'nothing to change');
      if (specTitle !== undefined || specDescription !== undefined) {
        spec.record(t.id, { title: specTitle, description: specDescription }, { source: 'edit', userId: user.id });
      }
      if (Object.keys(patch).length) {
        patch.updated_at = nowIso();
        update('tasks', t.id, patch);
      }
      emitState({ project_id: t.project_id, task_id: t.id });
      if (patch.status === 'ready' && !wasDone) scheduler.kick(t.project_id);
      return {
        type: a.type,
        ok: true,
        label: `${ref(t)}: ${bits.join(', ')}`,
        task_id: t.id,
        project_id: t.project_id,
      };
    }
    case 'start_task': {
      const t = taskFor(user, resolveTaskNumber(ctx.project_id, a.task_id));
      await startTask(t.id, user.id);
      return { type: a.type, ok: true, label: `Started ${ref(t)}`, task_id: t.id, project_id: t.project_id };
    }
    case 'stop_run': {
      const t = taskFor(user, resolveTaskNumber(ctx.project_id, a.task_id));
      const run = runner.getActiveRun(t.id);
      if (!run) throw new HttpError(400, `${ref(t)} has no active run`);
      runner.cancelRun(run.id);
      return { type: a.type, ok: true, label: `Stopped the run on ${ref(t)}`, task_id: t.id, project_id: t.project_id };
    }
    case 'answer_question': {
      const q = one<QuestionRow>('SELECT * FROM questions WHERE id = ?', Number(a.question_id));
      if (!q) throw new HttpError(404, 'that question no longer exists');
      const t = taskFor(user, q.task_id);
      const answer = asText(a.answer);
      runner.answerQuestion(q.id, answer, user.id);
      return {
        type: a.type,
        ok: true,
        label: `Answered on ${ref(t)}: ${truncate(answer, 40)}`,
        task_id: t.id,
        project_id: t.project_id,
      };
    }
    case 'add_comment': {
      const t = taskFor(user, resolveTaskNumber(ctx.project_id, a.task_id));
      const body = asText(a.body).trim();
      if (!body) throw new HttpError(400, 'the comment is empty');
      insert('comments', { task_id: t.id, kind: 'user', user_id: user.id, body, created_at: nowIso() });
      runner.activity(t.id, user.id, 'commented', { via: 'assistant' });
      emitState({ project_id: t.project_id, task_id: t.id });
      return { type: a.type, ok: true, label: `Commented on ${ref(t)}`, task_id: t.id, project_id: t.project_id };
    }
    case 'approve_task': {
      const t = taskFor(user, resolveTaskNumber(ctx.project_id, a.task_id));
      if (t.status !== 'review') throw new HttpError(400, `${ref(t)} is not in review`);
      update('tasks', t.id, { status: 'done', updated_at: nowIso() });
      runner.activity(t.id, user.id, 'approved', { via: 'assistant' });
      runner.cleanupTaskWorktree(t.id).catch(() => {});
      noteTaskDone(t.id);
      emitState({ project_id: t.project_id, task_id: t.id });
      return { type: a.type, ok: true, label: `Approved ${ref(t)}`, task_id: t.id, project_id: t.project_id };
    }
    case 'reopen_task': {
      const t = taskFor(user, resolveTaskNumber(ctx.project_id, a.task_id));
      if (!['review', 'done'].includes(t.status)) throw new HttpError(400, `${ref(t)} is not in review or done`);
      update('tasks', t.id, { status: 'ready', hold_run: 0, updated_at: nowIso() });
      runner.activity(t.id, user.id, 'reopened', { via: 'assistant' });
      runner.recordReopen(t.id, 'Reopened via the assistant');
      emitState({ project_id: t.project_id, task_id: t.id });
      return { type: a.type, ok: true, label: `Reopened ${ref(t)}`, task_id: t.id, project_id: t.project_id };
    }
    case 'delete_task': {
      const t = taskFor(user, resolveTaskNumber(ctx.project_id, a.task_id));
      if (!roleIn(user, t.project_id) || (user.role === 'member' && roleIn(user, t.project_id) !== 'admin'))
        throw new HttpError(403, 'only a project admin can delete tasks');
      if (runner.getActiveRun(t.id)) throw new HttpError(400, `${ref(t)} has an active run; stop it first`);
      dbRun('DELETE FROM tasks WHERE id = ?', t.id);
      emitState({ project_id: t.project_id, task_id: t.id });
      return { type: a.type, ok: true, label: `Deleted ${ref(t)}`, project_id: t.project_id };
    }
    case 'stop_all': {
      const p = projectFor(user, a.project_id, ctx);
      const n = runner.stopAllProjectRuns(p.id);
      return { type: a.type, ok: true, label: `Stopped ${n} run${n === 1 ? '' : 's'} in ${p.name}`, project_id: p.id };
    }
    case 'start_whiteboard': {
      const p = projectFor(user, a.project_id, ctx);
      const idea = asText(a.idea).trim();
      if (!idea) throw new HttpError(400, 'what is the idea?');
      const s = planMode.createSession(p.id, user.id, {}) as WhiteboardRef;
      planMode.sendMessage(s.id, idea);
      ui.push({ type: 'navigate', path: `/projects/${p.id}/plan?session=${s.id}` });
      return { type: a.type, ok: true, label: `Started a whiteboard: ${truncate(idea, 40)}`, project_id: p.id };
    }
    case 'delete_whiteboard': {
      const id = whiteboardTarget(ctx, a);
      if (id === null) throw new HttpError(400, 'which whiteboard?');
      const s = whiteboardFor(user, id);
      // The same call the Trash button makes: the session, its messages, its plan
      // files and its transcript all go, and a running turn is cancelled first.
      planMode.deleteSession(s.id);
      // They were looking at the one that just went: send them back to the
      // whiteboard list rather than leaving them on a session that is gone.
      if (ctx.whiteboard_id === s.id) ui.push({ type: 'navigate', path: `/projects/${s.project_id}/plan` });
      return {
        type: a.type,
        ok: true,
        label: `Deleted the whiteboard "${truncate(s.name, 50)}"`,
        project_id: s.project_id,
      };
    }
    case 'remember': {
      const said = asText(a.text).trim();
      if (!said) throw new HttpError(400, 'what should I remember?');
      const kind = assistantMemory.KINDS.find(k => k === asText(a.kind).toLowerCase());
      assistantMemory.remember(user.id, said, kind);
      return { type: a.type, ok: true, label: `Remembered: ${truncate(said, 60)}` };
    }
    case 'forget': {
      assistantMemory.forget(user.id, Number(a.memory_id));
      return { type: a.type, ok: true, label: 'Forgot that.' };
    }
    case 'set_goal': {
      const g = goals.create(user.id, {
        title: asText(a.title),
        ...(a.priority != null && a.priority !== '' && { priority: Number(a.priority) }),
        ...(a.deadline != null && { deadline: asText(a.deadline) }),
        ...(a.next_action != null && { next_action: asText(a.next_action) }),
      });
      return { type: a.type, ok: true, label: `Goal set: ${g.title}` };
    }
    case 'update_goal': {
      const g = goals.update(user.id, Number(a.goal_id), goalPatch(a));
      return { type: a.type, ok: true, label: `Goal #${g.id} updated` };
    }
    case 'finish_goal': {
      const g = goals.finish(user.id, Number(a.goal_id));
      return { type: a.type, ok: true, label: `Goal #${g.id} done` };
    }
    case 'accept_skill': {
      const skill = skills.accept(user.id, Number(a.version_id));
      return { type: a.type, ok: true, label: `Learned: ${truncate(skill.name, 60)}` };
    }
    case 'reject_skill': {
      skills.reject(user.id, Number(a.version_id));
      return { type: a.type, ok: true, label: 'Dropped that procedure.' };
    }
    case 'operate': {
      const pid = a.project_id ? projectFor(user, a.project_id, ctx).id : (ctx.project_id ?? null);
      return executeJobAction(user, a, { ...ctx, project_id: pid }, sessionId);
    }
    case 'confirm_action':
    case 'deny_action':
    case 'stop_job':
      return executeJobAction(user, a, ctx, sessionId);
    case 'query':
      // Reading only: runQuery is every lookup Friday can do, and none of them writes.
      return {
        type: a.type,
        ok: true,
        label: `Looked up ${asText(a.what, 'something')}`,
        detail: truncate(runQuery(user, a, ctx), MAX_QUERY_CHARS),
      };
  }
}

// ---------- reading, which is not scoped to the screen ----------
//
// Acting stays where the person is: a task_id in an action is the number on the
// board they have open, and nothing can be changed anywhere else. Reading has no
// reason to be that narrow - a spoken question is as likely to be about another
// project as about this one - so a query resolves its own project (by id, name or
// prefix) and takes a task named from anywhere as "FRI-7". Membership is still
// the wall: projectRole gates every lookup, exactly as requireProject does on the
// routes, so this reaches no further than the pages this person can already open.
//
// Every branch of runQuery is a SELECT or a file read: nothing here writes, and
// the columns that hold secrets - the settings table, github_connections'
// access_token, users' password_hash - are never selected. The widest thing this
// can do is make Friday say something out loud.

// Enough of a project to name it, read it and find its folder.
type ReadableProject = Pick<ProjectRow, 'id' | 'name' | 'prefix' | 'dir' | 'root_path'>;

const readableProjects = (user: ActingUser): ReadableProject[] =>
  many<ReadableProject>('SELECT id, name, prefix, dir, root_path FROM projects ORDER BY name').filter(p =>
    roleIn(user, p.id),
  );

// Which project a lookup is about: the one it named - by id, by name or by prefix,
// because someone speaking says "the Friday project", not "#3" - or, when it named
// none, the one they have open.
function readableProject(user: ActingUser, hint: unknown, ctx: Context): ReadableProject {
  const raw = typeof hint === 'string' || typeof hint === 'number' ? String(hint).trim() : '';
  const projects = readableProjects(user);
  if (!raw || raw.toLowerCase() === 'current') {
    const open = projects.find(p => p.id === ctx.project_id);
    if (!open) throw new HttpError(400, 'which project?');
    return open;
  }
  const want = raw.toLowerCase();
  const n = Number(raw);
  const found =
    Number.isInteger(n) && n > 0
      ? projects.find(p => p.id === n)
      : (projects.find(p => p.name.toLowerCase() === want) ??
        projects.find(p => (p.prefix ?? '').toLowerCase() === want) ??
        projects.find(p => p.name.toLowerCase().includes(want)));
  if (!found) throw new HttpError(404, `no project called "${raw}" is available to you`);
  return found;
}

// "FRI-7": a task written the way the app displays it, which is the only way to
// point at one that lives outside the project on screen.
const TASK_REF_RE = /^([A-Za-z][A-Za-z0-9]*)\s*-\s*(\d+)$/;

function readableTask(user: ActingUser, a: QueryAction, ctx: Context): TaskRow {
  // A project with no prefix shows its tasks as "#7", so accept that spelling too.
  const raw = asText(a.task_id).trim().replace(/^#/, '');
  const m = TASK_REF_RE.exec(raw);
  const project = m
    ? readableProjects(user).find(p => (p.prefix ?? '').toLowerCase() === m[1].toLowerCase())
    : readableProject(user, a.project_id, ctx);
  if (!project) throw new HttpError(404, `no project you can read has the prefix "${m![1]}"`);
  const num = Number(m ? m[2] : raw);
  if (!Number.isInteger(num) || num <= 0) throw new HttpError(400, `"${raw}" is not a task number`);
  const id = taskIdByNumber(project.id, num);
  if (!id) throw new HttpError(404, `${project.name} has no task ${displayId(project.prefix, num)}`);
  return taskFor(user, id);
}

// A date worth saying out loud: the day, never the machine timestamp.
const day = (iso: unknown) => (typeof iso === 'string' || typeof iso === 'number' ? String(iso) : '').slice(0, 10);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// One project in one line: what is on its board, what is moving and what is stuck.
// The snapshot uses it when no project is open, and `query projects` for all of them.
function projectSummary(p: Pick<ProjectRow, 'id' | 'name' | 'prefix'>): string {
  const counts = many<{ status: string; n: number }>(
    'SELECT status, COUNT(*) n FROM tasks WHERE project_id = ? AND parent_id IS NULL GROUP BY status',
    p.id,
  );
  const drafts = draftsOf(p.id).length;
  const active = one<{ c: number }>(
    `SELECT COUNT(*) c FROM runs WHERE project_id = ? AND status IN ('running','waiting')`,
    p.id,
  )!.c;
  // The same rule as the snapshot's own list of waiting questions: one the
  // counter agent is deciding on Autopilot (a decisions row still 'pending')
  // is not waiting on a person, so it is not counted as one either.
  const waiting = one<{ c: number }>(
    `SELECT COUNT(*) c FROM questions q JOIN tasks t ON t.id = q.task_id
     WHERE t.project_id = ? AND ${runner.OPEN_QUESTION_SQL}
       AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.question_id = q.id AND d.verdict = 'pending')`,
    p.id,
  )!.c;
  return (
    `- #${p.id} "${p.name}"${p.prefix ? ` (its tasks are ${p.prefix}-1, ${p.prefix}-2, ...)` : ''}: ${counts.map(c => `${c.n} ${c.status}`).join(', ') || 'no tasks'}` +
    `${drafts ? `, ${plural(drafts, 'ticket')} drafting` : ''}${active ? `, ${plural(active, 'run')} active` : ''}${waiting ? `, ${plural(waiting, 'question')} waiting` : ''}`
  );
}

// "all", "every", "everything" or "*" is the obvious way to ask about every
// project at once ("how many tasks are in review" from the dashboard); asking
// with none named while none is open on screen means the same thing, because
// there is nothing else the question could be about.
const EVERY_PROJECTS_WORDS = new Set(['all', 'every', 'everything', '*']);
function wantsEveryProject(hint: unknown, ctx: Context): boolean {
  const raw = asText(hint).trim().toLowerCase();
  return raw ? EVERY_PROJECTS_WORDS.has(raw) : ctx.project_id == null;
}

// One block per project, each cut to its share of MAX_QUERY_CHARS first, so a
// lookup across ten projects answers all ten instead of the first one eating
// the whole budget and leaving the rest silent.
function acrossProjects(user: ActingUser, build: (p: ReadableProject) => string): string {
  const projects = readableProjects(user);
  if (!projects.length) return 'You are not a member of any project.';
  const share = Math.max(200, Math.floor(MAX_QUERY_CHARS / projects.length));
  return projects.map(p => truncate(build(p), share)).join('\n\n');
}

function runQuery(user: ActingUser, a: QueryAction, ctx: Context): string {
  switch (a.what) {
    case 'jobs':
    case 'job':
      return jobsQuery(user, a);
    case 'skills': {
      const all = skills.list(user.id, { includeRetired: true });
      if (!all.length) return 'No skills learned yet.';
      const lines = all
        .slice(0, 30)
        .map(
          s =>
            `#${s.id} [${s.status}] ${s.name} (v${s.version}, used ${s.times_used}, succeeded ${s.times_succeeded}, failed ${s.times_failed})${s.description ? ` - ${truncate(s.description, 160)}` : ''}`,
        );
      if (all.length > 30) lines.push(`+${all.length - 30} more`);
      return lines.join('\n');
    }
    case 'goals': {
      const all = goals.list(user.id, true);
      if (!all.length) return 'No goals yet.';
      return all
        .map(
          g =>
            `#${g.id} [${g.status}] [P${g.priority}] ${g.title}${g.deadline ? ` (by ${g.deadline})` : ''}${g.next_action ? ` - next: ${g.next_action}` : ''}${g.notes ? ` - notes: ${truncate(g.notes, 200)}` : ''}`,
        )
        .join('\n');
    }
    case 'task': {
      const t = readableTask(user, a, ctx);
      const project = one<Pick<ProjectRow, 'name'>>('SELECT name FROM projects WHERE id = ?', t.project_id)!;
      const comments = many<Pick<CommentRow, 'body' | 'kind'> & { name: string | null }>(
        `SELECT c.body, c.kind, u.name FROM comments c LEFT JOIN users u ON u.id = c.user_id WHERE c.task_id = ? ORDER BY c.id DESC LIMIT 4`,
        t.id,
      );
      const run = one<Pick<RunRow, 'id' | 'status' | 'pr_url' | 'error'>>(
        'SELECT id, status, pr_url, error FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT 1',
        t.id,
      );
      const q = one<Pick<QuestionRow, 'question' | 'options'>>(
        `SELECT q.question, q.options FROM questions q WHERE q.task_id = ? AND ${runner.OPEN_QUESTION_SQL} ORDER BY q.id DESC LIMIT 1`,
        t.id,
      );
      const subtasks = many<Pick<TaskRow, 'id' | 'title' | 'status'>>(
        'SELECT id, title, status FROM tasks WHERE parent_id = ? ORDER BY id',
        t.id,
      );
      const parent = t.parent_id
        ? one<Pick<TaskRow, 'title'>>('SELECT title FROM tasks WHERE id = ?', t.parent_id)
        : null;
      const labels = many<Pick<LabelRow, 'name'>>(
        'SELECT l.name FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = ?',
        t.id,
      ).map(l => l.name);
      const assignee = t.assignee_id
        ? one<Pick<UserRow, 'name'>>('SELECT name FROM users WHERE id = ?', t.assignee_id)?.name
        : null;
      return [
        `Task ${taskDisplayId(t)} "${t.title}" [${t.status}] ${t.priority}${t.due_date ? ` due ${t.due_date}` : ''} in project #${t.project_id} "${project.name}"` +
          `${assignee ? `, assigned to ${assignee}` : ''}${labels.length ? `, labelled ${labels.join(', ')}` : ''}`,
        parent ? `It is a subtask of "${truncate(parent.title, 60)}".` : '',
        t.description ? `Spec: ${truncate(t.description, 1200)}` : 'No spec.',
        subtasks.length ? `Subtasks: ${subtasks.map(s => `"${truncate(s.title, 50)}" [${s.status}]`).join(', ')}` : '',
        run
          ? `Last run: run ${run.id} ${run.status}${run.pr_url ? `, PR ${run.pr_url}` : ''}${run.error ? `, error: ${truncate(run.error, 200)}` : ''}`
          : 'Never run.',
        q ? `Waiting question: ${q.question} options: ${parseJson<string[]>(q.options, []).join(' | ')}` : '',
        comments.length
          ? 'Recent comments:\n' +
            comments
              .reverse()
              .map(c => `- ${c.name ?? 'Friday'}: ${truncate(c.body, 300)}`)
              .join('\n')
          : '',
      ]
        .filter(Boolean)
        .join('\n');
    }
    case 'history': {
      const t = readableTask(user, a, ctx);
      const runs = many<
        Pick<RunRow, 'id' | 'status' | 'workflow_name' | 'cost_usd' | 'started_at' | 'finished_at' | 'pr_url' | 'error'>
      >(
        'SELECT id, status, workflow_name, cost_usd, started_at, finished_at, pr_url, error FROM runs WHERE task_id = ? ORDER BY id',
        t.id,
      );
      const questions = many<Pick<QuestionRow, 'question' | 'answer'>>(
        'SELECT question, answer FROM questions WHERE task_id = ? ORDER BY id',
        t.id,
      );
      const events = many<Pick<TaskActivityRow, 'type' | 'created_at'> & { name: string | null }>(
        `SELECT ta.type, ta.created_at, u.name FROM task_activity ta LEFT JOIN users u ON u.id = ta.user_id WHERE ta.task_id = ? ORDER BY ta.id DESC LIMIT 20`,
        t.id,
      ).reverse();
      const comments = many<Pick<CommentRow, 'body'> & { name: string | null }>(
        `SELECT c.body, u.name FROM comments c LEFT JOIN users u ON u.id = c.user_id WHERE c.task_id = ? ORDER BY c.id DESC LIMIT 12`,
        t.id,
      ).reverse();
      return [
        `Everything that happened on ${taskDisplayId(t)} "${t.title}" [${t.status}], created ${day(t.created_at)}:`,
        runs.length
          ? 'Runs:\n' +
            runs
              .map(
                (r, i) =>
                  `- run ${i + 1} (id ${r.id}) ${r.workflow_name} [${r.status}] $${Number(r.cost_usd).toFixed(2)}, started ${day(r.started_at)}${r.finished_at ? `, finished ${day(r.finished_at)}` : ''}${r.pr_url ? `, PR ${r.pr_url}` : ''}${r.error ? `, error: ${truncate(r.error, 200)}` : ''}`,
              )
              .join('\n')
          : 'Never run.',
        questions.length
          ? 'Questions Friday asked:\n' +
            questions
              .map(q => `- ${truncate(q.question, 180)} -> ${q.answer ? truncate(q.answer, 160) : 'still waiting'}`)
              .join('\n')
          : '',
        events.length
          ? 'Activity:\n' +
            events.map(e => `- ${day(e.created_at)} ${e.name ?? 'Friday'} ${e.type.replace(/_/g, ' ')}`).join('\n')
          : '',
        comments.length
          ? 'Comments:\n' + comments.map(c => `- ${c.name ?? 'Friday'}: ${truncate(c.body, 300)}`).join('\n')
          : '',
      ]
        .filter(Boolean)
        .join('\n');
    }
    case 'run': {
      const run = a.run_id
        ? one<RunRow>('SELECT * FROM runs WHERE id = ?', Number(a.run_id))
        : one<RunRow>('SELECT * FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT 1', readableTask(user, a, ctx).id);
      if (!run) throw new HttpError(404, 'there is no such run');
      if (!roleIn(user, run.project_id)) throw new HttpError(403, 'you are not a member of that project');
      const t = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', run.task_id);
      const stages = parseJson<StageState[]>(run.stages, []);
      return [
        `Run ${run.id} on ${t ? ref(t) : `task #${run.task_id}`} [${run.status}], workflow "${run.workflow_name}", $${Number(run.cost_usd).toFixed(2)}, branch ${run.branch}, started ${day(run.started_at)}${run.finished_at ? `, finished ${day(run.finished_at)}` : ''}`,
        run.pr_url ? `PR: ${run.pr_url}` : '',
        run.error ? `Error: ${truncate(run.error, 400)}` : '',
        stages.length
          ? 'Stages:\n' +
            stages
              .map((s, i) => `- ${i + 1}. ${s.title} [${s.status}]${s.summary ? `: ${truncate(s.summary, 400)}` : ''}`)
              .join('\n')
          : 'No stages recorded.',
      ]
        .filter(Boolean)
        .join('\n');
    }
    case 'projects': {
      const projects = readableProjects(user);
      return projects.length
        ? `Every project you can read:\n${projects.map(projectSummary).join('\n')}`
        : 'You are not a member of any project.';
    }
    case 'whiteboard': {
      // A whiteboard named by id or by name wins over the one on their screen:
      // "what did we say on the dunning whiteboard" is about that one, wherever
      // it lives. Only when they named none does the open one answer.
      const id =
        a.whiteboard_id === undefined || a.whiteboard_id === null || a.whiteboard_id === ''
          ? null
          : Number(a.whiteboard_id);
      if (id !== null && !Number.isFinite(id)) throw new HttpError(400, 'which whiteboard?');
      const wanted = asText(a.text).trim().toLowerCase();
      let named: WhiteboardRef | null =
        id !== null
          ? whiteboardFor(user, id)
          : !wanted && ctx.whiteboard_id
            ? whiteboardFor(user, ctx.whiteboard_id)
            : null;
      // Nothing named by id and nothing open: look through a project's own list,
      // and hand that list back when the name matches none of it.
      if (!named) {
        const project = readableProject(user, a.project_id, ctx);
        const boards = whiteboardsOf(project.id);
        named = (wanted ? boards.find(b => String(b.name).toLowerCase().includes(wanted)) : null) ?? null;
        if (!named) {
          return boards.length
            ? `Whiteboards in ${project.name} (most recent first):\n` +
                boards
                  .map(b => `- whiteboard ${b.id} [${b.status}] "${b.name}", last touched ${day(b.updated_at)}`)
                  .join('\n')
            : `${project.name} has no whiteboards.`;
        }
      }
      const messages = whiteboardMessages(named.id).slice(-8);
      const files = planMode.listFiles(named.id);
      return [
        `Whiteboard ${named.id} "${named.name}" [${named.status}] in project #${named.project_id}.`,
        messages.length
          ? 'The discussion, most recent last:\n' +
            messages.map(m => `- ${m.role === 'user' ? 'They' : 'Friday'}: ${truncate(m.content, 500)}`).join('\n')
          : 'Nothing has been said on it yet.',
        files.length
          ? 'Its plan documents:\n' + files.map(f => `-- ${f.name} --\n${truncate(f.content, 1200)}`).join('\n')
          : '',
      ]
        .filter(Boolean)
        .join('\n');
    }
    case 'memory': {
      if (asText(a.tier).toLowerCase() === 'assistant') {
        const mems = assistantMemory.list(user.id);
        const lessons = learning.assistantLessons(user.id);
        return [
          '### What I remember',
          mems.length ? mems.map(m => `[M${m.id}] (${m.kind}) ${m.text}`).join('\n') : '(nothing yet)',
          '### What I have learned about how you speak',
          lessons.length ? lessons.map(l => `- ${l.situation}: ${l.rule}`).join('\n') : '(nothing yet)',
        ].join('\n');
      }
      const wanted = memory.TIERS.find(t => t === asText(a.tier).toLowerCase()) ?? null;
      const tiers = wanted ? [wanted] : memory.TIERS;
      // The project tier lives inside the project folder, so it needs one; system
      // and global are this machine's and this Friday's, and need none.
      const project =
        tiers.includes('project') && (a.project_id || ctx.project_id) ? readableProject(user, a.project_id, ctx) : null;
      if (wanted === 'project' && !project) throw new HttpError(400, 'which project?');
      return tiers
        .map(tier => {
          if (tier === 'project' && !project) return '';
          const head = `### ${tier} memory${tier === 'project' ? ` of ${project!.name}` : ''}`;
          // The same read the Memory page makes, which seeds an empty tier folder if
          // there is none yet; nothing Friday has learned is touched.
          const files = memory.listFiles(tier, tier === 'project' ? project : null).filter(f => f.content.trim());
          return files.length
            ? `${head}\n${files.map(f => `-- ${f.name} --\n${truncate(f.content.trim(), 1500)}`).join('\n')}`
            : `${head}\n(nothing learned yet)`;
        })
        .filter(Boolean)
        .join('\n\n');
    }
    case 'workflows': {
      const workflowsText = (p: ReadableProject): string => {
        const rows = many<Pick<WorkflowRow, 'id' | 'name' | 'description' | 'definition' | 'source'>>(
          'SELECT id, name, description, definition, source FROM workflows WHERE project_id = ? ORDER BY name',
          p.id,
        );
        if (!rows.length) return `${p.name} has no workflows.`;
        return (
          `Workflows in ${p.name}:\n` +
          rows
            .map(w => {
              const def = parseJson<Partial<WorkflowDef>>(w.definition, {});
              const stages: Pick<StageDef, 'title'>[] = Array.isArray(def.stages) ? def.stages : [];
              return `- #${w.id} "${w.name}" (${w.source}), ${plural(stages.length, 'stage')}${stages.length ? `: ${stages.map(s => s.title).join(' > ')}` : ''}${w.description ? `. ${truncate(w.description, 160)}` : ''}`;
            })
            .join('\n')
        );
      };
      if (wantsEveryProject(a.project_id, ctx)) return acrossProjects(user, workflowsText);
      return workflowsText(readableProject(user, a.project_id, ctx));
    }
    case 'repos': {
      const reposText = (p: ReadableProject): string => {
        const rows = many<
          Pick<
            RepoRow,
            'id' | 'name' | 'full_name' | 'default_branch' | 'has_remote' | 'source' | 'is_reference' | 'last_synced_at'
          >
        >(
          'SELECT id, name, full_name, default_branch, has_remote, source, is_reference, last_synced_at FROM repos WHERE project_id = ? ORDER BY id',
          p.id,
        );
        if (!rows.length) return `${p.name} has no repositories yet.`;
        return (
          `Repositories in ${p.name}:\n` +
          rows
            .map(
              r =>
                `- #${r.id} ${r.name}${r.full_name ? ` (${r.full_name})` : ''} on branch ${r.default_branch}, ${r.source}${r.is_reference ? ', reference only' : ''}${r.has_remote ? ', has a remote' : ', local only'}${r.last_synced_at ? `, last synced ${day(r.last_synced_at)}` : ''}`,
            )
            .join('\n')
        );
      };
      if (wantsEveryProject(a.project_id, ctx)) return acrossProjects(user, reposText);
      return reposText(readableProject(user, a.project_id, ctx));
    }
    case 'waiting': {
      const rows = many<
        Pick<QuestionRow, 'id' | 'question' | 'options' | 'kind'> & {
          task_id: number;
          title: string;
          project_id: number;
          project_prefix: string | null;
        }
      >(
        // "What is waiting on me": only what actually is - a question the
        // counter agent is deciding on Autopilot (a decisions row still
        // 'pending') is Friday's until the agent parks it.
        `SELECT q.id, q.question, q.options, q.kind, t.id AS task_id, t.title, t.project_id, p.prefix AS project_prefix
         FROM questions q JOIN tasks t ON t.id = q.task_id JOIN projects p ON p.id = t.project_id
         WHERE ${runner.OPEN_QUESTION_SQL}
           AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.question_id = q.id AND d.verdict = 'pending')
         ORDER BY q.id`,
      ).filter(r => roleIn(user, r.project_id));
      return rows.length
        ? rows
            .map(
              r =>
                `- q${r.id} on ${displayId(r.project_prefix, taskNumber(r.project_id, r.task_id))} "${r.title}" (${r.kind}): ${r.question} options: ${parseJson<string[]>(r.options, []).join(' | ')}`,
            )
            .join('\n')
        : 'Nothing is waiting on you.';
    }
    case 'board': {
      const boardText = (p: ReadableProject): string => {
        const rows = many<{ status: string; n: number }>(
          'SELECT status, COUNT(*) n FROM tasks WHERE project_id = ? AND parent_id IS NULL GROUP BY status',
          p.id,
        );
        const top = many<Pick<TaskRow, 'id' | 'title' | 'status' | 'priority'>>(
          `SELECT id, title, status, priority FROM tasks WHERE project_id = ? AND status IN ('running','waiting','review') ORDER BY updated_at DESC LIMIT 12`,
          p.id,
        );
        const numberById = taskNumberMap(p.id);
        const drafts = draftsOf(p.id);
        return [
          `Board of ${p.name}: ${rows.map(r => `${r.n} ${r.status}`).join(', ') || 'empty'}${drafts.length ? `, plus ${drafts.length} drafting in Plan` : ''}`,
          ...top.map(t => `- ${displayId(p.prefix, numberById.get(t.id)!)} [${t.status}] ${t.priority} ${t.title}`),
          ...drafts.map(draftLine),
        ].join('\n');
      };
      if (wantsEveryProject(a.project_id, ctx)) return acrossProjects(user, boardText);
      return boardText(readableProject(user, a.project_id, ctx));
    }
    case 'runs': {
      const runsText = (p: ReadableProject): string => {
        const runs = many<Pick<RunRow, 'id' | 'task_id' | 'status' | 'stage_index' | 'stages' | 'cost_usd'>>(
          `SELECT id, task_id, status, stage_index, stages, cost_usd FROM runs WHERE project_id = ? AND status IN ('running','waiting')`,
          p.id,
        );
        return runs.length
          ? runs
              .map(r => {
                const st = parseJson<StageState[]>(r.stages, [])[r.stage_index];
                return `- run ${r.id} on ${displayId(p.prefix, taskNumber(p.id, r.task_id))} [${r.status}] stage "${st?.title}" ($${Number(r.cost_usd).toFixed(2)}): ${runner.lastActionLine(r.id)}`;
              })
              .join('\n')
          : 'No runs are active.';
      };
      if (wantsEveryProject(a.project_id, ctx)) return acrossProjects(user, p => `Runs in ${p.name}:\n${runsText(p)}`);
      return runsText(readableProject(user, a.project_id, ctx));
    }
    case 'search': {
      const text = asText(a.text).trim().toLowerCase();
      // "all" looks through every project this person is a member of; a name, a
      // prefix or an id picks one; naming none stays with the project on screen.
      const everywhere = asText(a.project_id).trim().toLowerCase() === 'all';
      const pid = everywhere
        ? null
        : a.project_id
          ? readableProject(user, a.project_id, ctx).id
          : (ctx.project_id ?? null);
      const rows = many<
        Pick<TaskRow, 'id' | 'project_id' | 'title' | 'status' | 'priority'> & {
          project_prefix: string | null;
          project_name: string;
        }
      >(
        `SELECT t.id, t.project_id, t.title, t.status, t.priority, p.prefix AS project_prefix, p.name AS project_name FROM tasks t JOIN projects p ON p.id = t.project_id
         WHERE (? IS NULL OR t.project_id = ?) AND (LOWER(t.title) LIKE ? OR LOWER(t.description) LIKE ?) ORDER BY t.updated_at DESC LIMIT 12`,
        pid ?? null,
        pid ?? null,
        `%${text}%`,
        `%${text}%`,
      ).filter(r => roleIn(user, r.project_id));
      // A ticket asked for a moment ago is often still being written, so a search
      // that only looked at tasks would wrongly answer "there is no such task".
      const drafts = text ? searchDrafts(user, pid, text) : [];
      // Whiteboards are named things too, so "the pricing whiteboard" is findable
      // by the same words a task would be.
      const boards = text
        ? many<Pick<PlanSessionRow, 'id' | 'name' | 'status' | 'project_id'> & { project_name: string }>(
            `SELECT s.id, s.name, s.status, s.project_id, p.name AS project_name FROM plan_sessions s JOIN projects p ON p.id = s.project_id
           WHERE (? IS NULL OR s.project_id = ?) AND LOWER(s.name) LIKE ? ORDER BY s.updated_at DESC LIMIT 5`,
            pid ?? null,
            pid ?? null,
            `%${text}%`,
          ).filter(r => roleIn(user, r.project_id))
        : [];
      const lines = [
        ...rows.map(
          r =>
            `- ${displayId(r.project_prefix, taskNumber(r.project_id, r.id))} [${r.status}] ${r.priority} ${r.title} (project #${r.project_id} "${r.project_name}")`,
        ),
        ...drafts.map(draftLine),
        ...boards.map(
          b =>
            `- whiteboard ${b.id} [${b.status}] "${b.name}" in project #${b.project_id} "${b.project_name}"; a thinking session, not a task`,
        ),
      ];
      if (lines.length) return lines.join('\n');
      return pid
        ? `Nothing in that project matches "${text}". Search again with project_id "all" to look through every project.`
        : `No task, draft or whiteboard matches "${text}".`;
    }
    default:
      throw new HttpError(400, `unknown query "${stringify(a.what)}"`);
  }
}

// ---------- the fast path: the Messages API ----------
//
// The CLI costs 4-8 s per turn just in process start-up and session replay.
// When an Anthropic API key is configured, the same prompt goes straight to the
// API with the conversation history from our own table, which lands in 1-2 s.
// Any API failure falls back to the CLI for that turn.

const API_URL = 'https://api.anthropic.com/v1/messages';
const HISTORY_TURNS = 14;

function apiKey(): string | null {
  const k = getSetting('anthropic_api_key');
  return k && k.trim() ? k.trim() : null;
}

// Two models, so the pass that talks to the person can be the fast one and the
// pass that follows a lookup can be the careful one (docs/voice-fix-plan.md,
// Findings B and Phase 6): a warm process on the CLI, waiting for the first
// token, is most of what makes every turn feel slow, and Haiku's first token
// arrives much sooner than Sonnet's. "haiku" and "sonnet" are the CLI's own
// aliases (`claude -p --model haiku` resolves to claude-haiku-4-5), so the warm
// and cold CLI paths take the choice as-is; only the Messages API needs the
// full id, via apiModelId below. Each pass is a built-in agent
// (services/builtinAgents.ts): an admin picks its model and effort in
// Settings > Built-in agents, and the older assistant_talk_model and
// assistant_query_model settings are still honoured there until a choice is made.
const talkAgent = (): AgentChoice => runAs('assistant_talk');
const queryAgent = (): AgentChoice => runAs('assistant_query');

// The Messages API takes a full model id, never the CLI's short alias, so the
// same choice is mapped to the id it names before it goes on the wire. A choice
// already holding a full id (an admin pinning a dated snapshot) passes through
// unchanged.
const API_MODEL_IDS: Record<string, string> = {
  sonnet: 'claude-sonnet-5',
  haiku: 'claude-haiku-4-5',
  opus: 'claude-opus-5',
  fable: 'claude-fable-5',
};
const apiModelId = (model: string): string => API_MODEL_IDS[model] ?? model;

// One message of the conversation as the Messages API takes it: plain text, or
// the blocks a screenshot rides in.
interface ApiImageBlock {
  type: 'image';
  source: { type: 'base64'; media_type: string; data: string };
}
interface ApiTextBlock {
  type: 'text';
  text: string;
}
interface ApiMessage {
  role: 'user' | 'assistant';
  content: string | (ApiImageBlock | ApiTextBlock)[];
}

// Everything in firstPrompt except the snapshot and the message, which go per
// turn - and, deliberately, except the habits block. warm.warmTurn discards
// and respawns a key's process the instant this string differs from the one
// it was spawned with (see PlainBrainOptions and warmTurn in warmClaude.ts),
// and habits.lessonsBlock's text changes after almost every clean turn:
// habits.reinforce nudges a lesson's confidence, which flips its "(certain:
// ...)" or "(unsure: ...)" suffix. With habits riding on this string, a
// perfectly ordinary turn made the next one look like a different brain, so
// every turn paid the CLI's ~2s spawn and lost the resumed session - one
// fresh process per turn instead of one for the whole conversation (measured
// on the live app's own session files under ~/.claude/projects). Built from
// stable fields only (the user's name) instead, the habits block travels in
// the per-turn message, diffed by habitsFor the same way the snapshot is.
function systemPrompt(user: NamedUser): string {
  return firstPrompt(user, {}, '(see the message)', '(see the message)').split(
    '\n\n## Snapshot of the app right now',
  )[0];
}

async function apiTurn(
  user: NamedUser,
  sessionId: number,
  snap: string,
  text: string,
  followUp: string | null,
  screen: Screen | null,
  model: string,
  priorRecap = '',
  onDelta?: (text: string) => void,
): Promise<{ text: string; cost: number } | null> {
  const key = apiKey();
  if (!key) return null;
  const history = many<Pick<AssistantTurnRow, 'role' | 'text'>>(
    'SELECT role, text FROM assistant_turns WHERE session_id = ? ORDER BY id DESC LIMIT ?',
    sessionId,
    HISTORY_TURNS,
  )
    .reverse()
    // The current user turn was already inserted; it is sent below with the snapshot.
    .slice(0, -1)
    .map((t): ApiMessage => ({
      role: t.role === 'user' ? 'user' : 'assistant',
      content: String(t.text),
    }));
  // The screenshot rides with this one message only: it is what the screen looks
  // like now, and history keeps text alone. Unlike the warm path, there is no
  // long-lived process here for a changing habits block to look like a
  // different brain to - every call already resends the whole system prompt
  // and history - so the block is simplest sent in full, every time, in the
  // per-turn message rather than the (now habits-free) system prompt.
  const habitsText = standingContext(user, text);
  const said = `${priorRecap}[Snapshot of the app right now]\n${snap}\n\n${habitsText ? `${habitsText}\n\n` : ''}${screen ? `[The image above is a screenshot of their screen, taken just now.]\n\n` : ''}${user.name} says: ${text}`;
  const messages: ApiMessage[] = [
    ...history,
    {
      role: 'user',
      content: screen
        ? [
            { type: 'image', source: { type: 'base64', media_type: screen.media_type, data: screen.data } },
            { type: 'text', text: said },
          ]
        : said,
    },
  ];
  if (followUp) {
    const [reply, results] = followUp.split('\n[[QUERY-RESULTS]]\n');
    messages.push({ role: 'assistant', content: reply }, { role: 'user', content: results ?? '' });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 40_000);
  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: apiModelId(model),
        max_tokens: 700,
        system: systemPrompt(user),
        messages,
        stream: !!onDelta,
      }),
    });
    if (!res.ok) {
      log.warn(`[assistant] API ${res.status}: ${truncate(await res.text(), 200)}; using the CLI for this turn`);
      return null;
    }
    // Streaming is asked for only when someone is listening for the prose: a
    // turn nobody speaks (the plain route, the second screenshot pass) has
    // nothing to gain from it and one less thing to go wrong.
    if (onDelta) return await readApiStream(res, onDelta);
    const data = asRecord(await res.json());
    const blocks: unknown[] = Array.isArray(data.content) ? data.content : [];
    const out = blocks
      .map(asRecord)
      .filter(c => c.type === 'text')
      .map(c => asText(c.text))
      .join('\n');
    const usage = asRecord(data.usage);
    // Rough cost so the session total stays meaningful; exact rates depend on the model.
    const cost = (Number(usage.input_tokens ?? 0) * 3 + Number(usage.output_tokens ?? 0) * 15) / 1_000_000;
    return { text: out, cost };
  } catch (err) {
    log.warn(`[assistant] API call failed: ${truncate(errorMessage(err), 200)}; using the CLI for this turn`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// The Messages API's own server-sent events: `content_block_delta` carries the
// answer a few characters at a time, and `message_start` / `message_delta`
// carry the token counts the cost is worked out from. Anything else in the
// stream is of no interest here.
interface ApiStreamEvent {
  type?: unknown;
  delta?: { type?: unknown; text?: unknown };
  message?: { usage?: { input_tokens?: unknown } };
  usage?: { output_tokens?: unknown };
}

async function readApiStream(res: Response, onDelta: (text: string) => void): Promise<{ text: string; cost: number }> {
  const body = res.body;
  let out = '';
  let inputTokens = 0;
  let outputTokens = 0;
  if (body) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line.slice(5).trim());
        } catch {
          continue;
        }
        const e = (parsed ?? {}) as ApiStreamEvent;
        if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && typeof e.delta.text === 'string') {
          out += e.delta.text;
          onDelta(e.delta.text);
        } else if (e.type === 'message_start') {
          inputTokens = Number(e.message?.usage?.input_tokens ?? 0) || 0;
        } else if (e.type === 'message_delta') {
          outputTokens = Number(e.usage?.output_tokens ?? 0) || outputTokens;
        }
      }
    }
  }
  return { text: out, cost: (inputTokens * 3 + outputTokens * 15) / 1_000_000 };
}

// ---------- the warm path: a long-lived CLI process per user ----------

// The last few turns of this session, in the shape a process that never saw
// them starting needs: recent back-and-forth, oldest first, the current turn's
// own (already-inserted) user row left off since the caller says that part
// itself.
function recentTurnsRecap(sessionId: number, userName: string): string {
  const history = many<Pick<AssistantTurnRow, 'role' | 'text'>>(
    'SELECT role, text FROM assistant_turns WHERE session_id = ? ORDER BY id DESC LIMIT ?',
    sessionId,
    HISTORY_TURNS,
  )
    .reverse()
    .slice(0, -1);
  return history.length
    ? `\n\n## Earlier in this conversation\n${history.map(t => `${t.role === 'user' ? userName : 'You'}: ${truncate(String(t.text), 300)}`).join('\n')}`
    : '';
}

async function warmTurnFor(
  user: NamedUser,
  session: SessionRow,
  snap: string,
  text: string,
  followUp: string | null,
  coldPrompt: string,
  priorRecap = '',
  onDelta?: (text: string) => void,
  pass: 'talk' | 'query' = 'talk',
): Promise<{ text: string; cost: number } | null> {
  const key = warmKey(user.id, pass);
  const agent = pass === 'query' ? queryAgent() : talkAgent();
  try {
    let prompt: string;
    if (pass === 'query') {
      // This pass runs on a different physical process than pass 1 - it never
      // saw that reply - so, unlike the talk pass's follow-up below, it gets
      // everything in one self-contained message: the per-turn shape, plus
      // what pass 1 said and what the lookup found, ending with coldPrompt's
      // usual instruction to give the final reply. The instructions and the
      // action catalogue are not repeated here - this key's process was
      // spawned with them as its system prompt (see prewarm above).
      const hb = standingContext(user, text);
      const recap = recentTurnsRecap(session.id, user.name);
      const [pass1Reply] = (followUp ?? '').split('\n[[QUERY-RESULTS]]\n');
      prompt = [
        laterPrompt(user, snap, text, hb) + recap + priorRecap,
        `## What you said a moment ago, before looking something up\n${pass1Reply || ''}`,
        coldPrompt,
      ].join('\n\n');
    } else if (warm.isFresh(key)) {
      // A fresh process already has every instruction it needs in its system
      // prompt (see prewarm above), so its first real turn is the per-turn
      // message, same as any later one - just with the full snapshot and
      // habits block instead of a diff, and the recap when the DB session
      // predates this process (a respawn after a crash, or the desktop's
      // always-warm process outliving the conversation that used it last).
      const recap = recentTurnsRecap(session.id, user.name);
      const hb = standingContext(user, text);
      lastHabits.set(key, hb);
      lastSnapshot.set(key, snap);
      prompt = laterPrompt(user, snap, text, hb) + recap + priorRecap;
    } else {
      // The warm process is mid-conversation, but the DB session just reset for
      // idle: it has no other way to hear what was said before the pause.
      prompt =
        laterPrompt(user, snapshotFor(key, snap), text, habitsFor(key, standingContext(user, text))) + priorRecap;
    }
    const r = await warm.warmTurn(key, prompt, {
      model: agent.model,
      effort: agent.effort,
      timeoutMs: TURN_TIMEOUT_MS,
      onDelta,
      // No tools: warmTurnFor is never reached for a screenshot pass (see
      // say() below), so a talk or query turn never has a reason to call one.
      allowedTools: NO_TOOLS,
      systemPrompt: systemPrompt(user),
      noMcp: true,
    });
    return { text: r.text, cost: r.cost };
  } catch (err) {
    log.warn(`[assistant] warm turn failed: ${truncate(errorMessage(err), 200)}; using a cold call for this turn`);
    return null;
  }
}

// ---------- the screenshot ----------
//
// Only the client can see the screen, so a look is a round trip: Friday asks
// with look_at_screen, the desktop app takes the shot, and the same thing is
// said again with the image attached. The API path sends it inline; the CLI
// cannot take an image on stdin, so it is written next to the turn's transcript
// and read from disk instead.

const SCREENSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function sweepScreenshots(): void {
  try {
    for (const name of fs.readdirSync(ASSIST_DIR)) {
      if (!name.startsWith('screen-')) continue;
      const p = path.join(ASSIST_DIR, name);
      if (Date.now() - fs.statSync(p).mtimeMs > SCREENSHOT_MAX_AGE_MS) fs.rmSync(p, { force: true });
    }
  } catch {
    /* housekeeping never fails a turn */
  }
}

function writeScreenshot(sessionId: number, screen: Screen): string | null {
  try {
    const ext = screen.media_type === 'image/png' ? 'png' : screen.media_type === 'image/webp' ? 'webp' : 'jpg';
    const file = path.join(ASSIST_DIR, `screen-${sessionId}-${Date.now()}.${ext}`);
    fs.writeFileSync(file, Buffer.from(screen.data, 'base64'));
    sweepScreenshots();
    return file;
  } catch (err) {
    log.warn(`[assistant] could not save the screenshot: ${truncate(errorMessage(err), 200)}`);
    return null;
  }
}

// ---------- a turn ----------

// Which brain answered a pass, in the order they are tried: the API (a key is
// set), this user's warm CLI process, or a cold CLI start. One structured line
// per turn - see logTurn below - is how every later speed fix proves its number.
type BrainPath = 'api' | 'warm' | 'cold';

function logTurn(opts: {
  sessionId: number;
  userId: number;
  paths: BrainPath[];
  models: string[];
  brainMs: number[];
  startedAt: number;
  needsScreen: boolean;
  queried: boolean;
  textChars: number;
}): void {
  log.info('[assistant] turn', {
    session_id: opts.sessionId,
    user_id: opts.userId,
    passes: opts.paths.length,
    paths: opts.paths,
    models: opts.models,
    brain_ms: opts.brainMs,
    total_ms: Math.round(performance.now() - opts.startedAt),
    needs_screen: opts.needsScreen,
    queried: opts.queried,
    text_chars: opts.textChars,
  });
}

// A listener for the reply as it is written, so the client can start speaking
// the first sentence long before the actions are known (step 4.2). Only the
// streaming route passes one; every other caller gets exactly today's turn.
export interface SayStream {
  // Prose the person is meant to hear, with the marker line and everything
  // after it already cut out.
  onDelta(text: string): void;
  // The pass that wrote that prose turned out to be a lookup after all, so it
  // was never the answer: drop whatever came of it, the real reply follows.
  onReset(): void;
}

export async function say(
  user: TurnUser,
  text: string,
  ctx: Context,
  screen: Screen | null = null,
  stream: SayStream | null = null,
): Promise<TurnResult> {
  const turnStartedAt = performance.now();
  text = asText(text).trim();
  if (!text) throw new HttpError(400, 'say something first');
  if (busy.has(user.id)) throw new HttpError(409, 'Friday is still working on the last thing you said');
  busy.add(user.id);
  try {
    fs.mkdirSync(ASSIST_DIR, { recursive: true });
    const { session, staleSessionId } = openSession(user.id);
    const priorRecap = staleSessionId ? idleRecap(staleSessionId, user.name) : '';
    // The same turn said again with a screenshot is one thing said, not two.
    const last = one<Pick<AssistantTurnRow, 'role' | 'text'>>(
      `SELECT role, text FROM assistant_turns WHERE session_id = ? ORDER BY id DESC LIMIT 1`,
      session.id,
    );
    if (!(screen && last?.role === 'user' && last.text === text)) {
      insert('assistant_turns', { session_id: session.id, role: 'user', text, actions: null, created_at: nowIso() });
    }
    const snap = snapshot(user, ctx);
    const shotPath = screen ? writeScreenshot(session.id, screen) : null;
    const cliSnap = shotPath
      ? `${snap}\nScreenshot of their screen, taken just now: ${shotPath} - open it with the Read tool and look before you answer.`
      : snap;
    const habitsBlock = habits.lessonsBlock(user);
    const memoryBlock = assistantMemory.recallBlock(user, text, MEMORY_BUDGET);
    const standing = [habitsBlock.text, memoryBlock.text].filter(Boolean).join('\n\n');
    const prompt = session.claude_session_id
      ? laterPrompt(user, cliSnap, text, memoryBlock.text)
      : firstPrompt(user, ctx, cliSnap, text, standing) + priorRecap;

    let cost = 0;
    let claudeSession = session.claude_session_id;
    const executed: ExecutedAction[] = [];
    const ui: UiAction[] = [];
    let parsed: Parsed = { say: '', actions: [], done: false, correction: null };
    let next = prompt;

    // At most two passes: the second exists only to answer a query.
    let lastReply = '';
    let followUp: string | null = null;
    const paths: BrainPath[] = [];
    const models: string[] = [];
    const brainMs: number[] = [];
    let everQueried = false;
    for (let pass = 0; pass < 2; pass++) {
      let replyText: string | undefined;
      const passStartedAt = performance.now();
      // Pass 0 talks to the person and is streamed; pass 1 is only reached when
      // pass 0 issued a query, and exists to finish the turn once the lookup is
      // in hand, so it can afford the model that follows instructions on a
      // lookup more carefully.
      const passKind: 'talk' | 'query' = pass === 0 ? 'talk' : 'query';
      const agent = passKind === 'talk' ? talkAgent() : queryAgent();
      const model = agent.model;
      // One filter per pass: the marker of the pass before it must not carry
      // over and silence this one.
      const prose = stream ? new ProseStream() : null;
      let streamedThisPass = false;
      const onDelta =
        stream && prose
          ? (chunk: string) => {
              const out = prose.push(chunk);
              if (!out) return;
              streamedThisPass = true;
              stream.onDelta(out);
            }
          : undefined;
      const fast = await apiTurn(
        user,
        session.id,
        snap,
        text,
        followUp,
        screen,
        model,
        followUp ? '' : priorRecap,
        onDelta,
      );
      // Second choice: this user's warm CLI process, one per pass (talk vs
      // query - see warmKey). A fresh talk process gets the full first prompt
      // (plus recent history if the conversation predates it); an existing one
      // already holds the conversation and gets the follow-up. The query
      // process is a different process that never saw pass 1, so it always
      // gets a self-contained prompt (see warmTurnFor). A turn with a
      // screenshot never goes through the warm pool: it has no tools (see
      // NO_TOOLS above), so it could not read the file it was just told
      // about. That one turn goes straight to the cold fallback below
      // instead, allowed Read there, exactly as it did before step 6.4.
      // A brain that wrote some prose and then failed hands the turn to the
      // next one, which starts writing the answer again from the beginning:
      // whatever was already said out loud has to be taken back first.
      const startOver = () => {
        if (!streamedThisPass) return;
        streamedThisPass = false;
        stream?.onReset();
      };
      if (!fast) startOver();
      const warmed =
        fast || shotPath
          ? null
          : await warmTurnFor(
              user,
              session,
              cliSnap,
              text,
              followUp,
              next,
              followUp ? '' : priorRecap,
              onDelta,
              passKind,
            );
      let brainPath: BrainPath;
      if (fast) {
        replyText = fast.text;
        cost += fast.cost;
        brainPath = 'api';
      } else if (warmed) {
        replyText = warmed.text;
        cost += warmed.cost;
        brainPath = 'warm';
      } else {
        const res = await runClaude({
          cwd: DATA_DIR,
          prompt: next,
          resume: claudeSession,
          outFile: path.join(ASSIST_DIR, `session-${session.id}-${Date.now()}.jsonl`),
          model,
          effort: agent.effort,
          permissionMode: 'default',
          // Reading is allowed only to look at the screenshot on disk.
          allowedTools: shotPath ? ['Read'] : [],
          maxTurns: shotPath ? 4 : 2,
          timeoutMs: TURN_TIMEOUT_MS,
          // Same plain-brain shape as the warm processes (docs/voice-fix-plan.md,
          // Findings B): the system prompt every warm process already gets, and
          // extended thinking off, so a rare cold fallback is not the one turn
          // that pays for several seconds of thinking before its first word.
          systemPrompt: systemPrompt(user),
          env: { MAX_THINKING_TOKENS: '0' },
        }).promise;
        cost += res.costUsd ?? 0;
        if (res.sessionId) claudeSession = res.sessionId;
        if (!res.ok)
          throw new HttpError(
            500,
            `Friday could not think that through: ${truncate(res.error ?? 'unknown failure', 200)}`,
          );
        replyText = res.resultText;
        brainPath = 'cold';
      }
      paths.push(brainPath);
      models.push(model);
      brainMs.push(Math.round(performance.now() - passStartedAt));
      lastReply = replyText ?? '';
      parsed = parseReply(replyText);

      // Friday wants to look at the screen and has none: nothing is said and
      // nothing is done this pass. The client takes the screenshot and says the
      // same thing again with it attached, and that turn is the real one.
      if (!screen && ctx.can_see_screen && parsed.actions.some(a => a.type === 'look_at_screen')) {
        startOver();
        update('assistant_sessions', session.id, {
          claude_session_id: claudeSession,
          cost_usd: (session.cost_usd ?? 0) + cost,
          updated_at: nowIso(),
        });
        logTurn({
          sessionId: session.id,
          userId: user.id,
          paths,
          models,
          brainMs,
          startedAt: turnStartedAt,
          needsScreen: true,
          queried: everQueried,
          textChars: 0,
        });
        return {
          session_id: session.id,
          turn_id: 0,
          say: '',
          actions: [],
          ui: [],
          done: false,
          cost_usd: cost,
          needs_screen: true,
        };
      }

      const results: string[] = [];
      let queried = false;
      for (const a of parsed.actions) {
        try {
          const r = await execute(user, a, ctx, ui, session.id);
          executed.push(r);
          if (isQuery(a)) {
            queried = true;
            everQueried = true;
            results.push(`Result of query ${asText(a.what)}:\n${r.detail ?? ''}`);
          }
        } catch (err) {
          executed.push({
            type: a.type,
            ok: false,
            label: `${a.type} failed`,
            detail: truncate(errorMessage(err), 200),
          });
        }
      }
      if (!queried) break;
      // The prompt tells it to write no prose in a reply that only looks
      // something up, but if it wrote some anyway that was not the answer.
      startOver();
      next = `${results.join('\n\n')}\n\n[Now give the final reply for what ${user.name} asked: the spoken prose first, then the ${MARKER} line.]`;
      followUp = `${lastReply}\n[[QUERY-RESULTS]]\n${next}`;
    }

    // Failures are part of what gets said, so the person is never told "done"
    // about something that did not happen. When nothing executed actually
    // succeeded and the model only wrote a bare acknowledgement (it never saw
    // the failure, so it had nothing else to say), that acknowledgement is
    // worse than silence - a query that failed should never be answered
    // "Done." - so only the failure is spoken.
    const failed = executed.filter(e => !e.ok);
    const allFailed = executed.length > 0 && failed.length === executed.length;
    const bareAck = parsed.say === 'Done.' || parsed.say === 'Okay.';
    const sayText = failed.length
      ? [
          allFailed && bareAck ? '' : parsed.say,
          ...failed.map(f => `Could not ${f.type.replace('_', ' ')}: ${f.detail}`),
        ]
          .filter(Boolean)
          .join(' ')
          .trim()
      : parsed.say;

    // Learn from the turn: a correction becomes a lesson (asynchronously); a
    // clean turn vouches for the lessons that were in the prompt, once per session.
    try {
      if (parsed.correction) {
        const prev = one<Pick<AssistantTurnRow, 'text'>>(
          `SELECT text FROM assistant_turns WHERE session_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1`,
          session.id,
        );
        habits.recordCorrection(
          user.id,
          session.id,
          parsed.correction.said || text,
          prev?.text ?? '',
          parsed.correction.meant,
        );
        habits
          .reflect(user)
          .then(ls => {
            if (ls.length) emitState();
          })
          .catch((err: unknown) =>
            log.warn(`[assistant] habit reflection failed: ${truncate(errorMessage(err), 200)}`),
          );
      } else if (habitsBlock.ids.length) {
        const seen = reinforcedThisSession.get(session.id) ?? new Set<number>();
        const fresh = habitsBlock.ids.filter(id => !seen.has(id));
        if (fresh.length) {
          habits.reinforce(fresh);
          fresh.forEach(id => seen.add(id));
          reinforcedThisSession.set(session.id, seen);
        }
      }
      if (!parsed.correction && memoryBlock.ids.length) assistantMemory.touch(memoryBlock.ids);
    } catch (err) {
      log.warn(`[assistant] learning skipped: ${truncate(errorMessage(err), 200)}`);
    }

    const turnId = insert('assistant_turns', {
      session_id: session.id,
      role: 'assistant',
      text: sayText,
      actions: JSON.stringify(executed.filter(e => e.type !== 'query' || !e.ok)),
      created_at: nowIso(),
    });
    update('assistant_sessions', session.id, {
      claude_session_id: claudeSession,
      cost_usd: (session.cost_usd ?? 0) + cost,
      status: parsed.done ? 'ended' : 'open',
      updated_at: nowIso(),
    });
    logTurn({
      sessionId: session.id,
      userId: user.id,
      paths,
      models,
      brainMs,
      startedAt: turnStartedAt,
      needsScreen: false,
      queried: everQueried,
      textChars: sayText.length,
    });
    const jobId = executed.find(e => e.type === 'operate' && e.ok)?.job_id;
    return {
      session_id: session.id,
      turn_id: turnId,
      say: sayText,
      actions: executed.filter(e => e.type !== 'query'),
      ...(jobId === undefined ? {} : { job_id: jobId }),
      ui,
      done: parsed.done,
      cost_usd: cost,
    };
  } finally {
    busy.delete(user.id);
  }
}
