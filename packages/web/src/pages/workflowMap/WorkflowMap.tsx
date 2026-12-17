import { NodeMap } from '../../components/nodeMap/NodeMap';
import type { WorkflowDef } from '../../api';
import { keyOfSelection, selectionOfKey, workflowTree, type WorkflowSelection } from './workflowTree';

// The workflow editor's Map view (task #142): the workflow's shape at a glance,
// in the same cards and lines the task page's Map tab draws a run with. It only
// selects - clicking a node opens that stage in the editor's own form below, so
// every edit still happens in the one place that already knows how to make it.

export function WorkflowMap({
  def,
  selected,
  errorStage,
  onSelect,
}: {
  def: WorkflowDef;
  selected: WorkflowSelection;
  errorStage: number | null;
  onSelect: (selection: WorkflowSelection) => void;
}) {
  return (
    <NodeMap
      root={workflowTree(def, errorStage)}
      selectedKey={keyOfSelection(selected)}
      onSelect={key => {
        const next = selectionOfKey(key);
        if (next != null) onSelect(next);
      }}
      label="Workflow map"
    />
  );
}
