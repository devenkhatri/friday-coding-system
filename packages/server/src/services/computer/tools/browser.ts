import { nonEmptyString, trimmedString, z } from '../../../validate.js';
import { currentBrowser } from '../browser.js';
import { register } from '../registry.js';

interface PageInfo {
  title: string;
  url: string;
}

const call = <T>(op: string, args: Record<string, unknown> = {}): Promise<T> =>
  currentBrowser().call(op, args) as Promise<T>;

const Max = z.number().int().min(500).max(20000).optional();

// Only the fields the caller gave, so the host applies its own defaults.
function given(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
}

export function registerBrowserTools(): void {
  register({
    name: 'browser.open',
    description: 'Open a web address in the browser (a bare domain gets https://).',
    risk: 'low',
    input: z.object({ url: nonEmptyString(2000) }),
    run: async ({ url }) => {
      const r = await call<PageInfo>('browser.open', { url });
      return { text: `Opened "${r.title}" at ${r.url}.` };
    },
  });

  register({
    name: 'browser.read',
    description:
      'Read the current page as an accessibility snapshot: the roles and names of its headings, links and controls.',
    risk: 'low',
    input: z.object({ max: Max }),
    run: async input => {
      const r = await call<PageInfo & { snapshot: string }>('browser.read', given(input));
      return { text: `Page "${r.title}" (${r.url})\n${r.snapshot}` };
    },
  });

  register({
    name: 'browser.text',
    description: 'Read the visible text of the current page.',
    risk: 'low',
    input: z.object({ max: Max }),
    run: async input => {
      const r = await call<{ text: string }>('browser.text', given(input));
      return { text: r.text };
    },
  });

  register({
    name: 'browser.find',
    description: 'Find elements on the page whose name matches the text, optionally of one role.',
    risk: 'low',
    input: z.object({ text: nonEmptyString(200), role: trimmedString(30).optional() }),
    run: async input => {
      const r = await call<{ matches: { ref: string; role: string; name: string }[] }>('browser.find', given(input));
      if (r.matches.length === 0) return { text: `Nothing on the page is named like "${input.text}".` };
      return { text: r.matches.map(m => `${m.ref}: ${m.role} "${m.name}"`).join('\n') };
    },
  });

  register({
    name: 'browser.click',
    description: 'Click an element by role (default button) and name. nth picks among several matches.',
    risk: 'low',
    input: z.object({
      name: nonEmptyString(200),
      role: trimmedString(30).optional(),
      nth: z.number().int().min(0).optional(),
    }),
    describeTarget: ({ name }) => Promise.resolve(name),
    run: async input => {
      const r = await call<PageInfo>('browser.click', given(input));
      return { text: `Clicked ${input.role ?? 'button'} "${input.name}"; now on "${r.title}" (${r.url}).` };
    },
  });

  register({
    name: 'browser.type',
    description:
      'Fill a field by name (or the focused one) with text, replacing what was there. submit presses Enter after.',
    risk: 'low',
    input: z.object({
      name: trimmedString(200).optional(),
      role: trimmedString(30).optional(),
      text: z.string().max(4000),
      submit: z.boolean().optional(),
    }),
    // A submit is the moment a form leaves the page, so the destructive pattern gets to see it.
    describeTarget: ({ name, submit, text }) =>
      Promise.resolve(submit || text.includes('\n') || text.includes('\r') ? `submit ${name ?? 'form'}` : null),
    run: async input => {
      await call('browser.type', given(input));
      return { text: `Typed ${input.text.length} characters${input.submit ? ' and submitted' : ''}.` };
    },
  });

  register({
    name: 'browser.press',
    description: 'Press a key or chord in the page, such as enter, tab, esc or ctrl+f.',
    risk: 'low',
    input: z.object({ keys: nonEmptyString(40) }),
    describeTarget: async ({ keys }) => {
      const last = keys.split('+').pop()?.trim().toLowerCase();
      if (last !== 'enter' && last !== 'return') return null;
      const focused = await call<{ name?: string }>('browser.focused');
      return focused.name || null;
    },
    run: async ({ keys }) => {
      await call('browser.press', { keys });
      return { text: `Pressed ${keys}.` };
    },
  });

  register({
    name: 'browser.scroll',
    description: 'Scroll the page. Positive dy scrolls down, negative up.',
    risk: 'low',
    input: z.object({ dy: z.number().int().min(-50).max(50) }),
    run: async ({ dy }) => {
      await call('browser.scroll', { dy });
      return { text: `Scrolled ${dy < 0 ? 'up' : 'down'} ${Math.abs(dy)}.` };
    },
  });

  register({
    name: 'browser.back',
    description: 'Go back one page in the tab history.',
    risk: 'low',
    input: z.object({}),
    run: async () => {
      const r = await call<PageInfo>('browser.back');
      return { text: `Went back to "${r.title}" (${r.url}).` };
    },
  });

  register({
    name: 'browser.tabs',
    description: 'List the open tabs.',
    risk: 'low',
    input: z.object({}),
    run: async () => {
      const r = await call<{ tabs: { index: number; title: string; url: string; active: boolean }[] }>('browser.tabs');
      const lines = r.tabs.map(t => `${t.index}: "${t.title}" (${t.url})${t.active ? ' active' : ''}`);
      return { text: lines.join('\n') || 'No tabs are open.' };
    },
  });

  register({
    name: 'browser.tab',
    description: 'Switch to the tab with this index (see browser_tabs).',
    risk: 'low',
    input: z.object({ index: z.number().int().min(0) }),
    run: async ({ index }) => {
      const r = await call<PageInfo>('browser.tab', { index });
      return { text: `Switched to tab ${index}: "${r.title}" (${r.url}).` };
    },
  });

  register({
    name: 'browser.shot',
    description: 'Take a screenshot of the browser page, for understanding what it looks like.',
    risk: 'low',
    input: z.object({}),
    run: async () => {
      const shot = await call<{ data: string; mediaType: 'image/jpeg'; width: number; height: number }>('browser.shot');
      return {
        text: `Screenshot of the browser page, ${shot.width}x${shot.height} image pixels. Browser tools take names, not coordinates; use the picture to understand, then browser_find/browser_click by name.`,
        image: { data: shot.data, mediaType: shot.mediaType },
      };
    },
  });

  register({
    name: 'browser.download',
    description: 'Click a link or button by name and save the file it downloads.',
    risk: 'medium',
    input: z.object({ name: nonEmptyString(200), role: trimmedString(30).optional() }),
    describeTarget: ({ name }) => Promise.resolve(name),
    run: async input => {
      const r = await call<{ path: string; size: number }>('browser.download', given(input));
      return { text: `Downloaded ${r.path} (${r.size} bytes).` };
    },
  });
}
