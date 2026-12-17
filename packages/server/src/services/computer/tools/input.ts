import { nonEmptyString, z } from '../../../validate.js';
import { register } from '../registry.js';
import { focusedTarget, targetAt } from '../target.js';
import { toPhysical } from '../view.js';

const Point = { x: z.number().int(), y: z.number().int() };

export function registerInputTools(): void {
  register({
    name: 'mouse.move',
    description: 'Move the pointer to a point, in screenshot pixels.',
    risk: 'low',
    input: z.object(Point),
    run: async ({ x, y }, job) => {
      await job.host.call('mouse.move', toPhysical(job.host, x, y));
      return { text: `Moved to (${x}, ${y}).` };
    },
  });

  register({
    name: 'mouse.click',
    description: 'Click at a point, in screenshot pixels.',
    risk: 'low',
    input: z.object({
      ...Point,
      button: z.enum(['left', 'right', 'middle']).default('left'),
      count: z.union([z.literal(1), z.literal(2)]).default(1),
    }),
    describeTarget: ({ x, y }, job) => targetAt(job.host, x, y),
    run: async ({ x, y, button, count }, job) => {
      await job.host.call('mouse.click', { ...toPhysical(job.host, x, y), button, count });
      return { text: `Clicked ${button}${count === 2 ? ' twice' : ''} at (${x}, ${y}).` };
    },
  });

  register({
    name: 'mouse.scroll',
    description: 'Scroll at a point, in screenshot pixels. Positive dy scrolls down, negative up.',
    risk: 'low',
    input: z.object({ ...Point, dy: z.number().int().min(-50).max(50) }),
    run: async ({ x, y, dy }, job) => {
      await job.host.call('mouse.scroll', { ...toPhysical(job.host, x, y), dy });
      return { text: `Scrolled ${dy < 0 ? 'up' : 'down'} ${Math.abs(dy)} at (${x}, ${y}).` };
    },
  });

  register({
    name: 'keyboard.type',
    description: 'Type text into the focused control.',
    risk: 'low',
    input: z.object({ text: nonEmptyString(4000) }),
    // A tab moves focus before a later Enter, so the target looked up now may not be the one Enter lands on.
    riskOf: ({ text }) => {
      const tab = text.indexOf('\t');
      const after = tab >= 0 ? text.slice(tab) : '';
      return after.includes('\n') || after.includes('\r') ? 'medium' : 'low';
    },
    // A newline in typed text is an Enter, so the policy sees what Enter would land on.
    describeTarget: async ({ text }, job) =>
      text.includes('\n') || text.includes('\r') ? focusedTarget(job.host) : null,
    run: async ({ text }, job) => {
      await job.host.call('keyboard.type', { text });
      return { text: `Typed ${text.length} characters.` };
    },
  });

  register({
    name: 'keyboard.press',
    description: 'Press a key or chord such as enter, ctrl+s or alt+tab.',
    risk: 'low',
    riskOf: ({ keys }) => {
      const parts = keys.split('+').map(k => k.trim().toLowerCase());
      const last = parts.at(-1);
      if (last !== 'delete' && last !== 'del') return 'low';
      return parts.slice(0, -1).includes('shift') ? 'high' : 'medium';
    },
    input: z.object({ keys: nonEmptyString(40) }),
    describeTarget: async ({ keys }, job) => {
      const last = keys.split('+').pop()?.trim().toLowerCase();
      return last === 'enter' || last === 'return' || last === 'numpadenter' || last === 'space'
        ? focusedTarget(job.host)
        : null;
    },
    run: async ({ keys }, job) => {
      await job.host.call('keyboard.press', { keys });
      return { text: `Pressed ${keys}.` };
    },
  });
}
