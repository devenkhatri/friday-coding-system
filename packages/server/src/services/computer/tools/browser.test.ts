import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeUser } from '../../../test/fixtures.js';
import { run } from '../../../db.js';
import { FakeHost } from '../../../test/fakeHost.js';
import { call, install, job } from '../../../test/computerTools.js';

vi.mock('../../claude.js', () => ({
  runClaude: vi.fn(),
  killTree: vi.fn(),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));

const { get } = await import('../registry.js');
const { setBrowser } = await import('../browser.js');
const { decide } = await import('../policy.js');
const stop = await import('../stop.js');

let browser: FakeHost;
beforeEach(() => {
  install();
  browser = new FakeHost();
  setBrowser(browser);
  for (const t of ['assistant_jobs', 'tool_executions', 'settings']) run(`DELETE FROM ${t}`);
  stop.clear();
});

async function decision(name: string, input: Record<string, unknown>) {
  const tool = get(name)!;
  const user = makeUser();
  return decide(tool, tool.input.parse(input), { ...job(), userId: user.id, status: 'running' });
}

describe('browser tools', () => {
  it('open and read render the page', async () => {
    browser.answers['browser.open'] = { title: 'Example', url: 'https://example.com/' };
    browser.answers['browser.read'] = { title: 'Example', url: 'https://example.com/', snapshot: '- heading "Hi"' };
    expect((await call('browser.open', { url: 'example.com' })).text).toBe('Opened "Example" at https://example.com/.');
    expect(browser.calls.at(-1)).toEqual({ op: 'browser.open', args: { url: 'example.com' } });
    expect((await call('browser.read', { max: 600 })).text).toBe(
      'Page "Example" (https://example.com/)\n- heading "Hi"',
    );
    expect(browser.calls.at(-1)?.args).toEqual({ max: 600 });
    await call('browser.read');
    expect(browser.calls.at(-1)?.args).toEqual({});
  });

  it('text returns the text', async () => {
    browser.answers['browser.text'] = { text: 'Hello there' };
    expect((await call('browser.text')).text).toBe('Hello there');
  });

  it('find lists matches or says nothing matched', async () => {
    browser.answers['browser.find'] = { matches: [{ ref: 'button:Submit:0', role: 'button', name: 'Submit' }] };
    expect((await call('browser.find', { text: 'sub' })).text).toBe('button:Submit:0: button "Submit"');
    browser.answers['browser.find'] = { matches: [] };
    expect((await call('browser.find', { text: 'zzz' })).text).toBe('Nothing on the page is named like "zzz".');
  });

  it('click, type and press say what happened', async () => {
    browser.answers['browser.click'] = { ok: true, title: 'Done', url: 'https://x.test/done' };
    expect((await call('browser.click', { name: 'Next', role: 'link' })).text).toBe(
      'Clicked link "Next"; now on "Done" (https://x.test/done).',
    );
    expect((await call('browser.click', { name: 'Go' })).text).toContain('Clicked button "Go"');
    browser.answers['browser.type'] = { ok: true };
    expect((await call('browser.type', { name: 'Name', text: 'Ada' })).text).toBe('Typed 3 characters.');
    expect(browser.calls.at(-1)).toEqual({ op: 'browser.type', args: { name: 'Name', text: 'Ada' } });
    expect((await call('browser.press', { keys: 'ctrl+f' })).text).toBe('Pressed ctrl+f.');
  });

  it('scroll, back, tabs and tab render', async () => {
    expect((await call('browser.scroll', { dy: -3 })).text).toBe('Scrolled up 3.');
    browser.answers['browser.back'] = { title: 'Prev', url: 'https://x.test/' };
    expect((await call('browser.back')).text).toBe('Went back to "Prev" (https://x.test/).');
    browser.answers['browser.tabs'] = {
      tabs: [
        { index: 0, title: 'A', url: 'https://a.test/', active: false },
        { index: 1, title: 'B', url: 'https://b.test/', active: true },
      ],
    };
    expect((await call('browser.tabs')).text).toBe('0: "A" (https://a.test/)\n1: "B" (https://b.test/) active');
    browser.answers['browser.tab'] = { title: 'A', url: 'https://a.test/' };
    expect((await call('browser.tab', { index: 0 })).text).toBe('Switched to tab 0: "A" (https://a.test/).');
  });

  it('shot returns the image and says to use names', async () => {
    browser.answers['browser.shot'] = { data: 'abc', mediaType: 'image/jpeg', width: 1280, height: 800, scale: 1 };
    const out = await call('browser.shot');
    expect(out.image).toEqual({ data: 'abc', mediaType: 'image/jpeg' });
    expect(out.text).toContain('1280x800 image pixels');
    expect(out.text).toContain('browser_find/browser_click by name');
  });

  it('download reports the file', async () => {
    browser.answers['browser.download'] = { path: 'C:/d/report.pdf', size: 2048 };
    expect((await call('browser.download', { name: 'Report' })).text).toBe('Downloaded C:/d/report.pdf (2048 bytes).');
    expect(get('browser.download')!.risk).toBe('medium');
  });

  it('uses the browser host, never the desktop one', async () => {
    const desktop = install();
    browser = new FakeHost();
    setBrowser(browser);
    browser.answers['browser.back'] = { title: 'P', url: 'u' };
    await call('browser.back');
    expect(desktop.calls).toEqual([]);
    expect(browser.calls).toHaveLength(1);
  });
});

describe('browser policy', () => {
  it('confirms a click on Submit and allows one on Next', async () => {
    expect((await decision('browser.click', { name: 'Submit' })).kind).toBe('confirm');
    expect((await decision('browser.click', { name: 'Next' })).kind).toBe('allow');
  });

  it('confirms typing with submit, allows typing without', async () => {
    expect((await decision('browser.type', { name: 'Name', text: 'x', submit: true })).kind).toBe('confirm');
    expect((await decision('browser.type', { name: 'Name', text: 'x' })).kind).toBe('allow');
    // A newline in the text is an Enter, so it is judged like submit.
    expect((await decision('browser.type', { name: 'Name', text: 'a\nb' })).kind).toBe('confirm');
  });

  it('judges enter by the focused element', async () => {
    browser.answers['browser.focused'] = { role: 'button', name: 'Delete account' };
    expect((await decision('browser.press', { keys: 'enter' })).kind).toBe('confirm');
    browser.answers['browser.focused'] = { role: 'textbox', name: 'Search' };
    expect((await decision('browser.press', { keys: 'enter' })).kind).toBe('allow');
    expect((await decision('browser.press', { keys: 'tab' })).kind).toBe('allow');
  });
});
