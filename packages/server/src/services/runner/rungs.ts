import { one } from '../../db.js';
import type { TaskRow } from '../../db/rows.js';
import { getLadder } from '../modelLadder.js';
import { EFFORT_VALUES } from '../../workflow-schema.js';
import type { StageDef } from '../../workflow-schema.js';
import { RUNGS, type EffortLevel, type ModelLadder, type Rung, type RungName } from '@friday/shared';
import { asEffortLevel } from '../effortLevel.js';

// Resolving a stage's model and effort from the project's ladder
// (docs/workflow-simplification-plan.md, Phase 3). Kept out of stage.ts, which is
// already long, and out of modelLadder.ts, which is about storing the ladder
// rather than reading a stage through it.

// What a stage actually runs as, once the ladder has had its say. `rung` is null
// for a stage that names a model outright, which is what the timeline shows.
export interface ResolvedStage {
  model: string;
  effort: string | undefined;
  rung: RungName | null;
}

// How far a task's effort level moves a stage's rung. A standard task resolves
// at 0, so the ladder is read exactly as the project wrote it.
export type RungShift = -1 | 0 | 1;

export const SHIFT_BY_EFFORT_LEVEL: Record<EffortLevel, RungShift> = { light: -1, standard: 0, deep: 1 };

// The task's own effort level, read as the stage starts rather than when the run
// began: a person who changes the level on the rail mid-run reaches the next
// stage to start, never the one already running. A row written before the column
// existed, or holding anything else, reads as standard.
export function effortLevelOf(taskId: number): EffortLevel {
  const row = one<Pick<TaskRow, 'effort_level'>>('SELECT effort_level FROM tasks WHERE id = ?', taskId);
  return asEffortLevel(row?.effort_level);
}

export function shiftForTask(taskId: number): RungShift {
  return SHIFT_BY_EFFORT_LEVEL[effortLevelOf(taskId)];
}

// Two rules keep a shift safe. The mechanical rung never moves: a merge or a
// copy edit gains nothing from a bigger model, and nothing below it is cheaper.
// The top rung cannot go higher either, so a shift up from `think` raises the
// effort by one step instead, capped at xhigh - `max` is a deliberate choice a
// person makes, not somewhere a shift lands you.
const EFFORT_CEILING = 'xhigh';

function raiseEffort(effort: string): string {
  const i = EFFORT_VALUES.indexOf(effort);
  const ceiling = EFFORT_VALUES.indexOf(EFFORT_CEILING);
  if (i === -1) return EFFORT_CEILING;
  return EFFORT_VALUES[Math.min(i + 1, ceiling)];
}

export function resolveRung(name: RungName, ladder: ModelLadder, shift: RungShift = 0): Rung {
  if (shift === 0 || name === 'mechanical') return { ...ladder[name] };
  // RUNGS is ordered strongest first, so moving up the ladder is moving down the
  // list: a shift of +1 on `build` lands on `think`.
  const i = RUNGS.indexOf(name);
  const next = RUNGS[i - shift];
  if (!next) return { ...ladder[name], effort: raiseEffort(ladder[name].effort) };
  return { ...ladder[next] };
}

// The stage's own model and effort, before any check escalation. A stage that
// names a `rung` takes the rung's model and effort from the project's ladder;
// its own `effort`, when it set one, still wins over the rung's, since a stage
// that asked to think harder means it. A stage with no rung is exactly what it
// always was: its own model, and its own effort or the CLI's default.
export function resolveStage(stage: StageDef, projectId: number, shift: RungShift = 0): ResolvedStage {
  if (!stage.rung) return { model: stage.model, effort: stage.effort, rung: null };
  const rung = resolveRung(stage.rung, getLadder(projectId), shift);
  return { model: rung.model, effort: stage.effort || rung.effort || undefined, rung: stage.rung };
}
