import type { WorkflowDef } from '../../api';
import type { MapNodeData } from '../../components/nodeMap/NodeMap';
import { checkSummary, finishSummary, gateLabel, modelLabel, SCOPE_LABEL } from '../../components/stageLabels';

// A workflow as the editor's Map view draws it (task #142): the workflow at the
// root, its stages in run order, a stage's check hanging off it, and what the
// run does at the end as the last node - the same pieces the editor's rail
// lists, laid out the way the task page's Map tab lays out a run of it.

// What the editor has selected: a stage by index, or the run's ending.
export type WorkflowSelection = number | 'finish';

export const FINISH_KEY = 'finish';
const stageKey = (i: number) => `stage:${i}`;
const checkKey = (i: number) => `check:${i}`;

const joined = (parts: (string | null | undefined)[]) => parts.filter(Boolean).join(' · ');

export function workflowTree(def: WorkflowDef, errorStage: number | null): MapNodeData {
  const n = def.stages.length;
  return {
    key: 'workflow',
    title: def.name.trim() || 'Workflow',
    meta: `${n} stage${n === 1 ? '' : 's'}`,
    selectable: false,
    children: [
      ...def.stages.map((s, i) => ({
        key: stageKey(i),
        index: i + 1,
        title: s.title || s.id,
        problem: errorStage === i,
        meta: joined([
          modelLabel(s),
          gateLabel(s.gate),
          s.scope === 'auto' ? `${SCOPE_LABEL.auto} scope` : s.scope ? SCOPE_LABEL[s.scope] : null,
          s.app ? 'product' : null,
        ]),
        children: s.check ? [{ key: checkKey(i), title: 'Check', meta: checkSummary(s.check) }] : [],
      })),
      { key: FINISH_KEY, title: 'When the run ends', meta: finishSummary(def.finalize) },
    ],
  };
}

export function keyOfSelection(selected: WorkflowSelection): string {
  return selected === 'finish' ? FINISH_KEY : stageKey(selected);
}

// A stage's check opens the stage it belongs to: the check is edited in that
// stage's own form.
export function selectionOfKey(key: string): WorkflowSelection | null {
  if (key === FINISH_KEY) return 'finish';
  const m = /^(?:stage|check):(\d+)$/.exec(key);
  return m ? Number(m[1]) : null;
}
