import { one, update } from '../../db.js';
import type { TaskRow } from '../../db/rows.js';
import { emitState } from '../../sse.js';
import { clipAtWord, nowIso } from '../../util.js';
import { taskTarget } from '../workflowTarget.js';
import { OVERVIEW_FIELD_NAMES } from './planEffort.js';
import type { RunRow } from './state.js';

// A video task's title, twice (docs/video-plan.md, Sub-project 3): the first
// sentence of the ask when the task is created, and the storyboard's Headline
// line once a person approves the storyboard - the way an approved plan's
// Effort line is read back onto the task (planEffort.ts).

export const TITLE_MAX = 80;

// The first sentence of what a person typed, cut at 80 characters on a word boundary. A sentence
// ends at a full stop, question mark or exclamation mark followed by a space, or
// at the first line break; text with no such end is taken whole.
export function titleFromAsk(text: string): string {
  const flat = text.trim();
  const end = /[.!?](?=\s|$)|\n/.exec(flat);
  const sentence = (end ? flat.slice(0, end[0] === '\n' ? end.index : end.index + 1) : flat).trim();
  return clipAtWord(sentence, TITLE_MAX);
}

// The overview block's Headline line, out of a storyboard document.
export function headlineFrom(planText: string | null | undefined): string | null {
  const fence = /```overview\s*\n([\s\S]*?)\n```/i.exec(planText ?? '');
  if (!fence) return null;
  const line = new RegExp(`^headline:\\s*([\\s\\S]*?)(?=\\n(?:${OVERVIEW_FIELD_NAMES}):|$)`, 'im').exec(fence[1]);
  const text = (line?.[1] ?? '').replace(/\s+/g, ' ').trim();
  return text ? clipAtWord(text, 120) : null;
}

// Approving a storyboard whose overview carries a Headline renames the task to
// it. Only video tasks: a code plan's headline is a summary, not a name.
export function applyPlanTitle(run: RunRow, planText: string | null | undefined): void {
  const headline = headlineFrom(planText);
  if (!headline || taskTarget(run.task_id) !== 'video') return;
  const task = one<Pick<TaskRow, 'title'>>('SELECT title FROM tasks WHERE id = ?', run.task_id);
  if (!task || task.title === headline) return;
  update('tasks', run.task_id, { title: headline, updated_at: nowIso() });
  emitState({ project_id: run.project_id, task_id: run.task_id });
}
