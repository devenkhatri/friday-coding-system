import { one, update } from '../../db.js';
import type { TaskRow } from '../../db/rows.js';
import { emitState } from '../../sse.js';
import { nowIso, truncate } from '../../util.js';
import { activity, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';
import { EFFORT_LEVELS, type EffortLevel } from '@friday/shared';

// The "Effort:" line of a plan stage's fenced overview block, and what approving
// that plan does with it (docs/workflow-simplification-plan.md, Phase 3).
//
// This is the most reliable of the three sources of a task's effort level: the
// draft agent guessed from a sentence, a person guessed from the ticket, but the
// planner has read the repository. So an approved plan that disagrees with the
// level on the task wins, and says on the timeline why it changed it.

// The sentence a plan stage's prompt must carry for any of this to happen. Kept
// here rather than in the seed YAML alone so the requirement has one home; a
// seed prompt quotes it word for word.
export const PLAN_EFFORT_INSTRUCTION =
  'Effort: light, standard or deep - how much thinking the rest of this task is worth now you have read the code - then " - " and one line saying why.';

// One line's worth: the level as its first word, and whatever reason follows it
// after a dash, a colon or a comma. A line naming none of the three levels is
// not a proposal at all, and is ignored rather than guessed at.
export function parseEffortLine(line: string | undefined): { level: EffortLevel; reason: string } | null {
  const text = (line ?? '').trim();
  const m = /^([a-z]+)\b[\s\-:,]*([\s\S]*)$/i.exec(text);
  if (!m) return null;
  const level = m[1].toLowerCase();
  if (!(EFFORT_LEVELS as readonly string[]).includes(level)) return null;
  return { level: level as EffortLevel, reason: truncate(m[2].trim(), 200) };
}

// The overview block's Effort line, read out of a plan document. Mirrors
// packages/web/src/pages/task/planOverview.ts's parser, narrowed to the one
// field the server acts on: the web parses the whole block to render it, and
// this parses one line to write it.
export const OVERVIEW_FIELD_NAMES = 'headline|goal|changes|decisions|risks|checks|effort';

export function planEffortFrom(planText: string | null | undefined): { level: EffortLevel; reason: string } | null {
  const fence = /```overview\s*\n([\s\S]*?)\n```/i.exec(planText ?? '');
  if (!fence) return null;
  const line = new RegExp(`^effort:\\s*([\\s\\S]*?)(?=\\n(?:${OVERVIEW_FIELD_NAMES}):|$)`, 'im').exec(fence[1]);
  return parseEffortLine(line?.[1]);
}

// Approving a plan whose overview names a different effort level moves the task
// onto it. A change lands on the next stage to start, never the one that just
// ran, which is exactly the stage the plan was written to brief.
export function applyPlanEffort(run: RunRow, planText: string | null | undefined, userId: number | null): void {
  const proposed = planEffortFrom(planText);
  if (!proposed) return;
  const task = one<Pick<TaskRow, 'effort_level'>>('SELECT effort_level FROM tasks WHERE id = ?', run.task_id);
  if (!task || task.effort_level === proposed.level) return;

  update('tasks', run.task_id, { effort_level: proposed.level, updated_at: nowIso() });
  activity(run.task_id, userId, 'effort_level_changed', {
    from: task.effort_level,
    to: proposed.level,
    reason: proposed.reason,
    source: 'plan',
  });
  emitRunEvent(run, {
    type: 'note',
    text: `The plan changed this task's effort level from ${task.effort_level} to ${proposed.level}${
      proposed.reason ? `: ${proposed.reason}` : '.'
    }`,
  });
  emitState({ project_id: run.project_id, task_id: run.task_id });
}
