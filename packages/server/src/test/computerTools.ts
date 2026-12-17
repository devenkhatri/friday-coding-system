import type { UiNode, UiTree } from '@friday/computer';
import { currentHost, setHost } from '../services/computer/host.js';
import { FakeHost } from './fakeHost.js';
import { clearRegistry, get, type JobContext, type ToolResult } from '../services/computer/registry.js';
import { registerAllTools } from '../services/computer/tools/index.js';

// Shared by the tool tests: a fresh FakeHost, a clean registry, and a way to call a tool by name.
export function install(): FakeHost {
  const host = new FakeHost();
  setHost(host);
  clearRegistry();
  registerAllTools();
  return host;
}

export function job(userId = 1): JobContext {
  return { jobId: 1, userId, projectId: null, host: currentHost() };
}

export async function call(name: string, input: Record<string, unknown> = {}, userId = 1): Promise<ToolResult> {
  const tool = get(name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.run(tool.input.parse(input), job(userId));
}

export function node(over: Partial<UiNode> & { id: number; name: string }): UiNode {
  return {
    depth: 0,
    role: 'Button',
    automationId: '',
    x: 0,
    y: 0,
    w: 100,
    h: 50,
    enabled: true,
    focused: false,
    offscreen: false,
    value: '',
    ...over,
  };
}

export function tree(nodes: UiNode[], truncated = false): UiTree {
  return { window: { handle: 42, title: 'Mail', process: 'mail' }, nodes, truncated };
}
