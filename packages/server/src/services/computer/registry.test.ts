import { describe, it, expect, beforeEach } from 'vitest';
import { z } from '../../validate.js';
import { clearRegistry, get, list, listings, register, type ToolDef } from './registry.js';

function tool(name: string): ToolDef<{ x: number }> {
  return {
    name,
    description: `the ${name} tool`,
    risk: 'low',
    input: z.object({ x: z.number() }),
    run: async () => ({ text: 'ok' }),
  };
}

beforeEach(() => clearRegistry());

describe('tool registry', () => {
  it('registers and looks a tool up by name', () => {
    register(tool('screen.shot'));
    expect(get('screen.shot')?.name).toBe('screen.shot');
    expect(get('nope')).toBeUndefined();
  });

  it('refuses a tool whose MCP name collides with another', () => {
    register(tool('a.b'));
    expect(() => register(tool('a_b'))).toThrow('same MCP name as a.b');
  });

  it('lists tools in registration order', () => {
    register(tool('b.one'));
    register(tool('a.two'));
    register(tool('c'));
    expect(list().map(t => t.name)).toEqual(['b.one', 'a.two', 'c']);
  });

  it('lists the MCP shape with a JSON schema of the input', () => {
    register(tool('screen.shot'));
    const [l] = listings();
    expect(l).toMatchObject({ name: 'screen.shot', description: 'the screen.shot tool', risk: 'low' });
    expect(Object.keys(l.inputSchema.properties as Record<string, unknown>)).toEqual(['x']);
  });

  it.each(['', 'Screen.shot', '1abc', 'a..b', 'a.', 'a-b', 'a b'])('rejects the invalid name %j', name => {
    expect(() => register(tool(name))).toThrow(/invalid tool name/);
  });

  it('rejects a duplicate name', () => {
    register(tool('screen.shot'));
    expect(() => register(tool('screen.shot'))).toThrow(/duplicate tool/);
  });
});
