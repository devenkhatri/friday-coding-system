import { runCheckCommand } from './checks.js';
import { emitRunEvent } from './events.js';
import { getStages, saveStages, type RunRow } from './state.js';
import type { StageDef } from '../../workflow-schema.js';

// check.baseline (docs/workflow-simplification-plan.md, Phase 3): a check
// whose command must produce the same result before and after the stage, not
// merely a green one after. This replaces what the Refactor seed's separate
// baseline and prove stages used to do by hand, as one key any workflow can
// set on a checked stage.
//
// Run once, by stage.ts's runStage before the stage's worker takes its first
// attempt, on the worktree exactly as the stage found it. Recorded on the
// stage's own row (state.ts's StageState.baseline_output) rather than kept in
// memory, so a server restart mid-stage neither re-runs the command against
// work already in progress nor loses what it recorded; checks.ts's
// runCommandCheck reads it back on every later round to compare against.

// A stage's very first attempt only: called from stage.ts guarded on
// `baseline_output` still being undefined, so a retry or a human resume of
// the same stage never re-takes it.
export async function takeBaseline(
  run: RunRow,
  stageIndex: number,
  stage: StageDef,
  stageEnv: Record<string, string>,
): Promise<void> {
  const command = stage.check?.command;
  if (!command) return;

  const r = await runCheckCommand(command, run.worktree, stage.timeoutMin * 60 * 1000, stageEnv);
  // A command that could not even start (bad shell, missing interpreter) still
  // records something to compare against: the same command will fail to start
  // again after the stage, which is itself a match.
  const baseline_output = { code: r.spawnError ? null : r.code, output: r.output, timedOut: r.timedOut };

  const stages = getStages(run);
  if (!stages[stageIndex]) return;
  stages[stageIndex] = { ...stages[stageIndex], baseline_output };
  saveStages(run.id, stages);

  const outcome = r.timedOut
    ? `timed out after ${stage.timeoutMin} min`
    : r.spawnError
      ? `could not start: ${r.spawnError}`
      : `exited with code ${r.code}`;
  emitRunEvent(run, {
    type: 'note',
    text: `Baseline taken for the "${stage.title}" stage's check: "${command}" ${outcome} before the stage started. The stage's check will fail if this changes, whether or not the baseline itself was green.`,
  });
}
