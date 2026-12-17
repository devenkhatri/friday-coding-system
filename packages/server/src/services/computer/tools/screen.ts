import type { Screenshot, UiNode, UiTree } from '@friday/computer';
import { nonEmptyString, trimmedString, z } from '../../../validate.js';
import { truncate } from '../../../util.js';
import { register } from '../registry.js';
import { toView } from '../view.js';
import type { Host } from '../host.js';

const MAX_TEXT = 12000;

function renderNode(host: Host, n: UiNode, indent: number): string {
  const r = toView(host, n);
  let line = `${'  '.repeat(indent)}#${n.id} ${n.role} "${n.name}" [${r.x},${r.y} ${r.w}x${r.h}]`;
  if (n.focused) line += ' focused';
  if (!n.enabled) line += ' disabled';
  if (n.value) line += ` value="${truncate(n.value, 80)}"`;
  return line;
}

function header(tree: UiTree): string {
  const w = tree.window;
  return `Window "${w.title}" (${w.process}, handle ${w.handle})`;
}

export function registerScreenTools(): void {
  register({
    name: 'screen.shot',
    description:
      'Take a screenshot of the primary display. Every coordinate for mouse tools and every ui.tree bound is in the pixels of this image.',
    risk: 'low',
    input: z.object({}),
    run: async (_input, job) => {
      const shot = (await job.host.call('screen.shot', {})) as Screenshot;
      return {
        text: `Screenshot of the primary display, ${shot.width}x${shot.height} image pixels. Every coordinate you pass to mouse tools and every bound ui.tree reports is in these image pixels.`,
        image: { data: shot.data, mediaType: shot.mediaType },
      };
    },
  });

  register({
    name: 'ui.tree',
    description:
      'List the controls of the foreground window as an indented tree: id, role, name, bounds in screenshot pixels, and state.',
    risk: 'low',
    input: z.object({
      depth: z.number().int().min(1).max(20).default(12),
      max: z.number().int().min(1).max(400).default(400),
      include_offscreen: z.boolean().default(false),
    }),
    run: async ({ depth, max, include_offscreen }, job) => {
      const tree = (await job.host.call('ui.tree', { depth, max })) as UiTree;
      const lines = [header(tree)];
      for (const n of tree.nodes) {
        if (n.offscreen && !include_offscreen) continue;
        lines.push(renderNode(job.host, n, n.depth));
      }
      if (tree.truncated) lines.push(`(truncated at ${max} nodes)`);
      return { text: truncate(lines.join('\n'), MAX_TEXT) };
    },
  });

  register({
    name: 'ui.find',
    description: 'Find controls on the foreground window whose name matches the text, optionally of one role.',
    risk: 'low',
    input: z.object({ text: nonEmptyString(200), role: trimmedString(40).optional() }),
    run: async ({ text, role }, job) => {
      const args: Record<string, unknown> = { text, max: 50 };
      if (role) args.role = role;
      const found = (await job.host.call('ui.find', args)) as { nodes?: UiNode[] } | UiNode[];
      const nodes = Array.isArray(found) ? found : (found?.nodes ?? []);
      if (nodes.length === 0) return { text: `No control named like "${text}" is on the foreground window.` };
      return { text: truncate(nodes.map(n => renderNode(job.host, n, 0)).join('\n'), MAX_TEXT) };
    },
  });
}
