import { StatusDot } from '../../ui';
import { layoutTree, NODE_H, NODE_W, type TreeNode } from './layout';

// A tree of cards joined by elbow lines: the task page's Map tab draws a run
// with it, and the workflow editor's Map view draws a workflow. Both are views
// of a stage list, so they share one visual language - a card per piece of
// work with its name and one line of what matters, a dot for where it got to,
// and a click that opens the detail the page already knows how to show.

export interface MapNodeData extends TreeNode {
  title: string;
  // One quiet line under the title: status, duration, model, gate.
  meta?: string;
  // A runner status for the dot; no dot when absent.
  status?: string;
  // The position a stage holds in its workflow, shown as a small badge.
  index?: number;
  // Marks a node the page has a problem with, such as a failing validation.
  problem?: boolean;
  // Whether clicking the node means anything. A root that only names the
  // whole is drawn as a card but is not a button.
  selectable?: boolean;
  children?: MapNodeData[];
}

export function NodeMap({
  root,
  selectedKey,
  onSelect,
  label,
}: {
  root: MapNodeData;
  selectedKey: string | null;
  onSelect: (key: string) => void;
  label: string;
}) {
  const layout = layoutTree(root);

  return (
    <div className="overflow-auto rounded-xl border border-bord bg-panel2/40 p-4" role="group" aria-label={label}>
      <div className="relative" style={{ width: layout.width, height: layout.height }}>
        <svg className="absolute inset-0 pointer-events-none" width={layout.width} height={layout.height} aria-hidden>
          {layout.edges.map(e => (
            <path key={e.key} d={e.d} fill="none" stroke="var(--border-2)" strokeWidth={1} />
          ))}
        </svg>
        {layout.nodes.map(({ node, x, y }) => (
          <MapCard
            key={node.key}
            node={node}
            x={x}
            y={y}
            selected={node.key === selectedKey}
            onSelect={() => onSelect(node.key)}
          />
        ))}
      </div>
    </div>
  );
}

function MapCard({
  node,
  x,
  y,
  selected,
  onSelect,
}: {
  node: MapNodeData;
  x: number;
  y: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const selectable = node.selectable !== false;
  const border = selected
    ? 'border-accent bg-accent-soft'
    : node.problem
      ? 'border-danger/60 bg-panel'
      : 'border-bord bg-panel';
  const body = (
    <>
      <span className="flex items-center gap-2 min-w-0">
        {node.status && <StatusDot status={node.status} />}
        {node.index != null && (
          <span className="w-4.5 h-4.5 shrink-0 inline-flex items-center justify-center rounded-md bg-panel2 border border-bord text-[10px] font-semibold text-muted tabular-nums">
            {node.index}
          </span>
        )}
        <span
          className={`text-[12.5px] font-medium truncate ${selected ? 'text-accent' : 'text-ink-strong'}`}
          title={node.title}
        >
          {node.title}
        </span>
      </span>
      {node.meta && (
        <span className="block text-[11px] text-faint truncate mt-0.5" title={node.meta}>
          {node.meta}
        </span>
      )}
    </>
  );
  const style = { left: x, top: y, width: NODE_W, height: NODE_H };
  const shape = `absolute flex flex-col justify-center text-left px-3 rounded-lg border ${border}`;

  if (!selectable)
    return (
      <div className={shape} style={style} data-node={node.key}>
        {body}
      </div>
    );
  return (
    <button
      type="button"
      data-node={node.key}
      aria-pressed={selected}
      onClick={onSelect}
      className={`${shape} transition-colors ${selected ? '' : 'hover:border-bord2'} focus:outline-none focus-visible:ring-1 focus-visible:ring-accent`}
      style={style}
    >
      {body}
    </button>
  );
}
