import { truncate } from '../../../util.js';
import { z } from '../../../validate.js';
import { register } from '../registry.js';

export function registerClipboardTools(): void {
  register({
    name: 'clipboard.get',
    description: 'Read the text on the clipboard.',
    risk: 'low',
    input: z.object({}),
    run: async (_input, job) => {
      const out = (await job.host.call('clipboard.get', {})) as { text?: string } | undefined;
      const text = out?.text ?? '';
      return { text: text ? truncate(text, 4000) : '(clipboard is empty)' };
    },
  });

  register({
    name: 'clipboard.set',
    description: 'Replace the clipboard text.',
    risk: 'medium',
    input: z.object({ text: z.string().max(100000) }),
    run: async ({ text }, job) => {
      await job.host.call('clipboard.set', { text });
      return { text: `Clipboard set (${text.length} characters).` };
    },
  });
}
