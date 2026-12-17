import type { UiTree } from '@friday/computer';
import type { Host } from './host.js';
import { toView } from './view.js';

// What a click or a key press would land on, by control name. The policy reads it.

async function foregroundTree(host: Host, args: Record<string, unknown> = {}): Promise<UiTree | null> {
  try {
    return (await host.call('ui.tree', args)) as UiTree;
  } catch {
    return null;
  }
}

// x, y are view-space. The deepest named node containing the point wins.
export async function targetAt(host: Host, x: number, y: number): Promise<string | null> {
  const tree = await foregroundTree(host, { depth: 20, max: 400 });
  if (!tree) return null;
  let best: { depth: number; name: string } | null = null;
  for (const node of tree.nodes) {
    if (!node.name || node.offscreen) continue;
    const r = toView(host, node);
    if (x < r.x || y < r.y || x > r.x + r.w || y > r.y + r.h) continue;
    if (!best || node.depth >= best.depth) best = { depth: node.depth, name: node.name };
  }
  return best?.name ?? null;
}

export async function focusedTarget(host: Host): Promise<string | null> {
  const tree = await foregroundTree(host);
  return tree?.nodes.find(n => n.focused)?.name || null;
}
