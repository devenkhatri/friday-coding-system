import type { AssistantGoal, GoalStatus } from '@friday/shared';
import { many, one, insert, update as updateRow } from '../db.js';
import type { AssistantGoalRow } from '../db/rows.js';
import { HttpError, nowIso, truncate } from '../util.js';
import { addPromptSection } from './computer/operatorPrompt.js';
import { clamp, jaccard, tokenize } from './learning/types.js';

// What a person is working toward over days (docs/cognitive-architecture-plan.md,
// "Goals"): not a task on the board, but the thing a few tasks and jobs serve.
// The talk brain sets and updates them, the operator is told which ones a job may
// serve, and the Memory page lists them.

export const STATUSES: readonly GoalStatus[] = ['active', 'paused', 'done'];

const MIN_PRIORITY = 1;
const MAX_PRIORITY = 4;
const DEFAULT_PRIORITY = 2;
const MATCH_AT = 0.15;
const LINE_GOALS = 8;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function toGoal(r: AssistantGoalRow): AssistantGoal {
  return { ...r, status: STATUSES.find(s => s === r.status) ?? 'active' };
}

function byId(id: number): AssistantGoal | null {
  const r = one<AssistantGoalRow>('SELECT * FROM assistant_goals WHERE id = ?', id);
  return r ? toGoal(r) : null;
}

function mine(userId: number, id: number): AssistantGoal {
  const g = byId(id);
  if (!g || g.user_id !== userId) throw new HttpError(404, 'goal not found');
  return g;
}

// Active first, then paused, then done; most urgent first; the soonest deadline
// before none; the most recently touched first after that.
export function list(userId: number, includeDone = false): AssistantGoal[] {
  return many<AssistantGoalRow>(
    `SELECT * FROM assistant_goals WHERE user_id = ? ${includeDone ? '' : "AND status != 'done'"}
     ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END,
       priority ASC, deadline IS NULL, deadline ASC, updated_at DESC, id DESC`,
    userId,
  ).map(toGoal);
}

const cleanPriority = (v: unknown): number => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? clamp(n, MIN_PRIORITY, MAX_PRIORITY) : DEFAULT_PRIORITY;
};

function cleanDeadline(v: string | null | undefined): string | null {
  if (v === null || v === undefined || v === '') return null;
  const s = v.trim();
  // Round-trip through Date so 2026-02-31 is refused rather than rolled into March.
  const d = new Date(s + 'T00:00:00Z');
  if (!DATE.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s)
    throw new HttpError(400, 'a deadline is a date (YYYY-MM-DD)');
  return s;
}

function cleanTitle(v: string | null | undefined): string {
  const t = truncate((v ?? '').trim(), 400);
  if (!t) throw new HttpError(400, 'a goal needs a title');
  return t;
}

export interface NewGoal {
  title: string;
  priority?: number;
  deadline?: string | null;
  next_action?: string;
  notes?: string;
  project_id?: number | null;
  task_id?: number | null;
}

export function create(userId: number, input: NewGoal): AssistantGoal {
  const now = nowIso();
  const id = insert('assistant_goals', {
    user_id: userId,
    project_id: input.project_id ?? null,
    task_id: input.task_id ?? null,
    title: cleanTitle(input.title),
    priority: input.priority === undefined ? DEFAULT_PRIORITY : cleanPriority(input.priority),
    deadline: cleanDeadline(input.deadline),
    next_action: truncate(String(input.next_action ?? '').trim(), 400),
    notes: truncate(String(input.notes ?? '').trim(), 2000),
    created_at: now,
    updated_at: now,
  });
  return byId(id)!;
}

export interface GoalPatch {
  title?: string;
  priority?: number;
  deadline?: string | null;
  next_action?: string;
  notes?: string;
  status?: GoalStatus;
}

export function update(userId: number, id: number, patch: GoalPatch): AssistantGoal {
  const g = mine(userId, id);
  const now = nowIso();
  const set: Partial<AssistantGoalRow> = { updated_at: now };
  if (patch.title !== undefined) set.title = cleanTitle(patch.title);
  if (patch.priority !== undefined) set.priority = cleanPriority(patch.priority);
  if (patch.deadline !== undefined) set.deadline = cleanDeadline(patch.deadline);
  if (patch.next_action !== undefined) set.next_action = truncate(String(patch.next_action).trim(), 400);
  if (patch.notes !== undefined) set.notes = truncate(String(patch.notes).trim(), 2000);
  if (patch.status !== undefined) {
    const status = STATUSES.find(s => s === patch.status);
    if (!status) throw new HttpError(400, 'a goal is active, paused or done');
    set.status = status;
    if (status === 'done') {
      if (g.status !== 'done') set.finished_at = now;
    } else set.finished_at = null;
  }
  updateRow('assistant_goals', id, set);
  return byId(id)!;
}

export function finish(userId: number, id: number): AssistantGoal {
  return update(userId, id, { status: 'done' });
}

// Active goals that share words with what was said, best match first.
export function matching(userId: number, text: string, k = 3): AssistantGoal[] {
  const said = tokenize(text);
  return list(userId)
    .filter(g => g.status === 'active')
    .map(g => ({ g, s: jaccard(said, tokenize(`${g.title} ${g.notes} ${g.next_action}`)) }))
    .filter(x => x.s >= MATCH_AT)
    .sort((a, b) => b.s - a.s)
    .slice(0, k)
    .map(x => x.g);
}

// One line for the talk brain's snapshot.
export function goalsLine(userId: number): string {
  const active = list(userId).filter(g => g.status === 'active');
  if (!active.length) return '';
  return (
    'Goals: ' +
    active
      .slice(0, LINE_GOALS)
      .map(
        g =>
          `#${g.id} [P${g.priority}] ${g.title}${g.deadline ? ` (by ${g.deadline})` : ''}${g.next_action ? ` - next: ${g.next_action}` : ''}`,
      )
      .join('; ')
  );
}

// What the operator is told about the goals a job may serve. It may record
// progress with the goals.update tool.
export function promptSection(user: { id: number }, goalText: string): string {
  const found = matching(user.id, goalText);
  if (!found.length) return '';
  return [
    '## Active goals this may serve',
    ...found.map(
      g =>
        `#${g.id} ${g.title}${g.next_action ? ` - next: ${g.next_action}` : ''}${g.notes ? `\n  ${truncate(g.notes, 300)}` : ''}`,
    ),
    'When this job finished something a goal was waiting on, you may call goals_update with that goal_id and the new next_action or status.',
  ].join('\n');
}

addPromptSection((job, user) => promptSection(user, job.goal));
