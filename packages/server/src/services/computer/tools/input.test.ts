import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeUser } from '../../../test/fixtures.js';
import { run } from '../../../db.js';
import type { FakeHost } from '../../../test/fakeHost.js';
import { call, install, job, node, tree } from '../../../test/computerTools.js';

vi.mock('../../claude.js', () => ({
  runClaude: vi.fn(),
  killTree: vi.fn(),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));

const { get } = await import('../registry.js');
const { decide } = await import('../policy.js');
const stop = await import('../stop.js');

let host: FakeHost;
const s = 1568 / 2560;
beforeEach(() => {
  host = install();
  for (const t of ['assistant_jobs', 'tool_executions', 'settings']) run(`DELETE FROM ${t}`);
  stop.clear();
  // A window holding a Send button and a Cancel button, in physical pixels.
  host.answers['ui.tree'] = tree([
    node({ id: 1, role: 'Window', name: 'Mail', w: 2560, h: 1440 }),
    node({ id: 2, depth: 1, name: 'Send', x: 100, y: 100, w: 400, h: 200, focused: true }),
    node({ id: 3, depth: 1, name: 'Cancel', x: 1000, y: 100, w: 400, h: 200 }),
  ]);
});

describe('mouse tools', () => {
  it('click converts to physical pixels and passes button and count', async () => {
    const out = await call('mouse.click', { x: 100, y: 200, button: 'right', count: 2 });
    expect(host.calls.at(-1)).toEqual({
      op: 'mouse.click',
      args: { x: Math.round(100 / s), y: Math.round(200 / s), button: 'right', count: 2 },
    });
    expect(out.text).toContain('at (100, 200)');
  });

  it('click defaults to a single left click', async () => {
    expect((await call('mouse.click', { x: 1, y: 2 })).text).toBe('Clicked left at (1, 2).');
    expect(host.calls.at(-1)?.args).toMatchObject({ button: 'left', count: 1 });
  });

  it('move and scroll convert too', async () => {
    await call('mouse.move', { x: 10, y: 20 });
    expect(host.calls.at(-1)).toEqual({ op: 'mouse.move', args: { x: Math.round(10 / s), y: Math.round(20 / s) } });
    expect((await call('mouse.scroll', { x: 10, y: 20, dy: 3 })).text).toBe('Scrolled down 3 at (10, 20).');
    expect(host.calls.at(-1)?.args).toMatchObject({ dy: 3 });
  });

  it('describeTarget finds the deepest named node under the point, or null', async () => {
    const tool = get('mouse.click')!;
    const input = (x: number, y: number) => tool.input.parse({ x, y });
    expect(await tool.describeTarget!(input(Math.round(200 * s), Math.round(200 * s)), job())).toBe('Send');
    expect(await tool.describeTarget!(input(1500, 800), job())).toBe('Mail');
    host.answers['ui.tree'] = tree([node({ id: 1, name: 'Send', x: 0, y: 0, w: 10, h: 10 })]);
    expect(await tool.describeTarget!(input(900, 800), job())).toBeNull();
  });

  it('swallows a host error when describing the target', async () => {
    host.answers['ui.tree'] = () => {
      throw new Error('gone');
    };
    const tool = get('mouse.click')!;
    expect(await tool.describeTarget!(tool.input.parse({ x: 1, y: 1 }), job())).toBeNull();
  });
});

describe('keyboard tools', () => {
  it('type and press call the host', async () => {
    expect((await call('keyboard.type', { text: 'hello' })).text).toBe('Typed 5 characters.');
    expect((await call('keyboard.press', { keys: 'ctrl+s' })).text).toBe('Pressed ctrl+s.');
    expect(host.calls.map(c => c.op)).toEqual(['keyboard.type', 'keyboard.press']);
  });

  it('press resolves the focused control only for enter and space', async () => {
    const tool = get('keyboard.press')!;
    expect(await tool.describeTarget!(tool.input.parse({ keys: 'ctrl+enter' }), job())).toBe('Send');
    expect(await tool.describeTarget!(tool.input.parse({ keys: 'ctrl+s' }), job())).toBeNull();
    expect(await tool.describeTarget!(tool.input.parse({ keys: 'return' }), job())).toBe('Send');
    expect(await tool.describeTarget!(tool.input.parse({ keys: 'numpadenter' }), job())).toBe('Send');
  });
});

describe('keyboard risk and targets', () => {
  it('press: shift+delete is high, a chord ending in delete is medium, others stay low', () => {
    const tool = get('keyboard.press')!;
    const risk = (keys: string) => tool.riskOf!(tool.input.parse({ keys }));
    expect(risk('shift+delete')).toBe('high');
    expect(risk('Ctrl + Shift + Delete')).toBe('high');
    expect(risk('delete')).toBe('medium');
    expect(risk('ctrl+delete')).toBe('medium');
    expect(risk('ctrl+s')).toBe('low');
    expect(risk('shift+enter')).toBe('low');
  });

  it('press: shift+delete decides confirm through the policy', async () => {
    const tool = get('keyboard.press')!;
    const ctx = { ...job(), userId: makeUser().id, status: 'running' as const };
    expect((await decide(tool, tool.input.parse({ keys: 'shift+delete' }), ctx)).kind).toBe('confirm');
  });

  it('press: del counts as delete', () => {
    const tool = get('keyboard.press')!;
    const risk = (keys: string) => tool.riskOf!(tool.input.parse({ keys }));
    expect(risk('shift+del')).toBe('high');
    expect(risk('del')).toBe('medium');
    expect(risk('ctrl+del')).toBe('medium');
  });

  it('type: a tab followed later by a newline is medium, either alone is low', () => {
    const tool = get('keyboard.type')!;
    const risk = (text: string) => tool.riskOf!(tool.input.parse({ text }));
    expect(risk('a\tb\nc')).toBe('medium');
    expect(risk('a\nb\tc')).toBe('low');
    expect(risk('a\tb')).toBe('low');
    expect(risk('a\nb')).toBe('low');
  });

  it('type: a newline or carriage return resolves the focused control, plain text does not', async () => {
    const tool = get('keyboard.type')!;
    const target = (text: string) => tool.describeTarget!(tool.input.parse({ text }), job());
    expect(await target('hello\nworld')).toBe('Send');
    expect(await target('a\r\nb')).toBe('Send');
    expect(await target('hello')).toBeNull();
  });

  it('type: a newline into a Send button decides confirm', async () => {
    const tool = get('keyboard.type')!;
    const ctx = { ...job(), userId: makeUser().id, status: 'running' as const };
    expect((await decide(tool, tool.input.parse({ text: 'hi\nthere' }), ctx)).kind).toBe('confirm');
    expect((await decide(tool, tool.input.parse({ text: 'hi' }), ctx)).kind).toBe('allow');
  });
});

describe('policy over a click', () => {
  it('confirms over Send and allows over Cancel', async () => {
    const tool = get('mouse.click')!;
    const ctx = { ...job(), userId: makeUser().id, status: 'running' as const };
    const over = (x: number, y: number) => decide(tool, tool.input.parse({ x, y }), ctx);
    expect((await over(Math.round(200 * s), Math.round(200 * s))).kind).toBe('confirm');
    expect((await over(Math.round(1200 * s), Math.round(200 * s))).kind).toBe('allow');
  });
});
