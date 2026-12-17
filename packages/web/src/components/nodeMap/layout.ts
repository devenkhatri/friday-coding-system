// Where every node of a map sits, as plain arithmetic rather than a graph
// library: the maps Friday draws are small trees (a run and its stages, a
// workflow and its stages), so a fixed card size and one column per depth is
// all the layout they need. Three columns (run, stage, round) come to 672px, so
// a map fits the workflow editor's form column on a 1280px-wide window.
//
// Each leaf takes a row of its own, in order, so the stages read top to bottom
// the way they ran; a parent sits centred on the rows its children took, the
// same shape as the reference "agent map" this view was modelled on.

export const NODE_W = 200;
export const NODE_H = 52;
export const COL_GAP = 36;
export const ROW_GAP = 10;

export interface TreeNode {
  key: string;
  children?: TreeNode[];
}

export interface Placed<T extends TreeNode> {
  node: T;
  x: number;
  y: number;
}

export interface Edge {
  key: string;
  // An SVG path from the parent's right edge to the child's left edge, as an
  // elbow through the gap between their columns.
  d: string;
}

export interface Layout<T extends TreeNode> {
  nodes: Placed<T>[];
  edges: Edge[];
  width: number;
  height: number;
}

export function layoutTree<T extends TreeNode>(root: T): Layout<T> {
  const nodes: Placed<T>[] = [];
  const edges: Edge[] = [];
  let rows = 0;
  let depthMax = 0;

  // Returns the node's own top, so its parent can centre itself on its children.
  // A parent is listed before its children, so the cards' document order - and
  // with it the keyboard's tab order - reads a stage before its rounds.
  const place = (node: T, depth: number): number => {
    depthMax = Math.max(depthMax, depth);
    const placed: Placed<T> = { node, x: depth * (NODE_W + COL_GAP), y: 0 };
    nodes.push(placed);
    const kids = (node.children ?? []) as T[];
    if (kids.length === 0) {
      placed.y = rows * (NODE_H + ROW_GAP);
      rows += 1;
      return placed.y;
    }
    const tops = kids.map(k => place(k, depth + 1));
    placed.y = (tops[0] + tops[tops.length - 1]) / 2;
    const fromX = placed.x + NODE_W;
    const fromY = placed.y + NODE_H / 2;
    const trunkX = fromX + COL_GAP / 2;
    kids.forEach((k, i) => {
      const toY = tops[i] + NODE_H / 2;
      edges.push({ key: `${node.key}>${k.key}`, d: `M${fromX} ${fromY}H${trunkX}V${toY}H${fromX + COL_GAP}` });
    });
    return placed.y;
  };

  place(root, 0);
  return {
    nodes,
    edges,
    width: (depthMax + 1) * NODE_W + depthMax * COL_GAP,
    height: rows * NODE_H + Math.max(0, rows - 1) * ROW_GAP,
  };
}
