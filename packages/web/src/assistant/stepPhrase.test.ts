import { describe, it, expect } from 'vitest';
import { stepPhrase, isParkedSkip } from './jobs';

describe('stepPhrase', () => {
  const p = (tool: string, detail: string) => stepPhrase({ tool, detail });
  it.each([
    ['screen.shot', 'screen.shot {}', 'Looked at the screen'],
    ['ui.tree', 'ui.tree {}', 'Read the window'],
    ['ui.find', 'ui.find {"text":"Save"}', 'Looked for "Save"'],
    ['mouse.click', 'mouse.click {"x":10,"y":20}', 'Clicked at 10, 20'],
    ['mouse.click', 'mouse.click on "Save button"', 'Clicked Save button'],
    ['keyboard.type', 'keyboard.type {"text":"hello"}', 'Typed 5 characters'],
    ['keyboard.press', 'keyboard.press {"keys":"ctrl+s"}', 'Pressed ctrl+s'],
    ['window.focus', 'window.focus {"handle":4}', 'Switched window'],
    ['app.open', 'app.open {"name":"Calculator"}', 'Opened Calculator'],
    ['app.open', 'name: Calculator', 'Opened Calculator'],
    ['clipboard.get', 'clipboard.get {}', 'Read the clipboard'],
    ['clipboard.set', 'clipboard.set {"text":"x"}', 'Set the clipboard'],
    ['fs.read', 'fs.read {"path":"C:\\\\a\\\\notes.txt"}', 'Read notes.txt'],
    ['fs.write', 'path: C:/a/out.md, content: hi', 'Wrote out.md'],
    ['fs.list', 'fs.list {"path":"C:/Users/me/Downloads/"}', 'Listed Downloads'],
    ['fs.move', 'fs.move {"from":"C:/a/x.txt","to":"C:/b/x.txt"}', 'Moved x.txt'],
    ['fs.delete', 'fs.delete {"path":"C:/a/old.txt"}', 'Deleted old.txt'],
    ['browser.open', 'browser.open {"url":"https://example.com"}', 'Opened https://example.com'],
    ['browser.read', 'browser.read {}', 'Read the page'],
    ['browser.click', 'browser.click {"name":"Sign in"}', 'Clicked "Sign in"'],
    ['browser.type', 'browser.type {"name":"Search","text":"x"}', 'Typed into "Search"'],
    ['goals.update', 'goals.update {}', 'Updated a goal'],
    ['skills.load', 'skills.load {"id":3}', 'Read a procedure'],
  ])('%s: %s', (tool, detail, phrase) => {
    expect(p(tool, detail)).toBe(phrase);
  });

  it('truncates a long command to 60 characters', () => {
    const out = p('system.exec', `system.exec {"command":"${'a'.repeat(100)}"}`);
    expect(out.startsWith('Ran: aaaa')).toBe(true);
    expect(out).toHaveLength('Ran: '.length + 60);
  });

  it('falls back to the raw detail for an unknown tool or an unreadable one', () => {
    expect(p('mystery.tool', 'mystery.tool {"a":1}')).toBe('mystery.tool {"a":1}');
    expect(p('fs.read', 'refused: outside the allowed folders')).toBe('refused: outside the allowed folders');
  });
});

describe('isParkedSkip', () => {
  it('is only a refusal whose reason is that the job is waiting', () => {
    expect(isParkedSkip({ decision: 'refused', detail: 'job is waiting' })).toBe(true);
    expect(isParkedSkip({ decision: 'refused', detail: 'job is stopped' })).toBe(false);
    expect(isParkedSkip({ decision: 'allow', detail: 'job is waiting' })).toBe(false);
  });
});
