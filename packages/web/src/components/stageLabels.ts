import type { CheckDef, Gate, StageDef, StageScope, WorkflowDef } from '../api';

// What PipelineChips and the workflow editor's rail and add-stage menu show
// about a stage's model, kept out of PipelineChips.tsx itself (a component
// file) so exporting them does not disable fast refresh there.

// A stage that names a rung shows the rung, not the placeholder model the
// schema fills in for compatibility (docs/workflow-simplification-plan.md,
// Phase 3) - a stage that names a model outright still shows it as-is.
export function modelLabel(s: StageDef): string {
  return s.rung ?? s.model;
}

// A judge that names no model of its own runs as the stage does; the schema
// fills its `model` with the stage's own resolved value in that case, so the
// two being equal is how the web tells "follows the stage" from "explicitly
// set to something else" without re-deriving the judge defaults here.
export function judgeLabel(s: StageDef): string {
  const judge = s.check?.judge;
  if (!judge) return '';
  return judge.model === s.model ? 'judged' : `judged by ${judge.model}`;
}

// What a stage's gate says on a chip, a rail row or a map node: nothing for a
// stage that simply runs on, "gate" when a person approves it, "Friday
// confirms" when the counter agent does. One copy, so the rail, the add-stage
// menu, the pipeline strip and the map never disagree.
export function gateLabel(gate: Gate): string | null {
  if (gate === 'human') return 'gate';
  if (gate === 'agent') return 'Friday confirms';
  return null;
}

// What the list page and the stage header say about a check, in one breath.
export function checkSummary(check: CheckDef): string {
  const parts = [];
  if (check.command) parts.push('command');
  if (check.judge) parts.push(`judged by ${check.judge.model}`);
  return `${parts.join(' + ')} · up to ${check.rounds} round${check.rounds === 1 ? '' : 's'}`;
}

// Where a stage runs, in the words the Scope field offers it with.
export const SCOPE_LABEL: Record<StageScope | 'auto', string> = {
  repo: 'This repository',
  project: 'Whole project',
  auto: 'Automatic',
};

// What a workflow does once its last stage is through, as the rail's "When the
// run ends" row and the map's closing node both say it.
export function finishSummary(finalize: WorkflowDef['finalize']): string {
  return `${finalize.commit ? 'commit' : 'no commit'} · ${finalize.pr === 'auto' ? 'PR' : 'no PR'}`;
}
