import type { ToolRisk } from '@friday/shared';
import { z } from '../../validate.js';
import type { Host } from './host.js';

// Tools register themselves here; the policy, the audit log and the MCP surface
// all read this one table.

export interface JobContext {
  jobId: number;
  userId: number;
  projectId: number | null;
  host: Host;
}

export interface ToolImage {
  data: string;
  mediaType: 'image/jpeg' | 'image/png';
}

export interface ToolResult {
  text: string;
  image?: ToolImage;
}

export interface ToolDef<I extends Record<string, unknown> = Record<string, unknown>> {
  name: string; // dotted, e.g. 'screen.shot'
  description: string;
  risk: ToolRisk;
  // The risk of this one call, when it depends on the input (app.open with arguments, a write of a script).
  riskOf?: (input: I) => ToolRisk;
  input: z.ZodType<I>;
  // What this call would act on (a control's name); the policy uses it.
  describeTarget?: (input: I, job: JobContext) => Promise<string | null>;
  run: (input: I, job: JobContext) => Promise<ToolResult>;
}

export type AnyTool = ToolDef<Record<string, unknown>>;

export interface ToolListing {
  name: string;
  description: string;
  risk: ToolRisk;
  mcp_name: string;
  inputSchema: Record<string, unknown>;
}

const NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const tools = new Map<string, AnyTool>();

export function register<I extends Record<string, unknown>>(def: ToolDef<I>): void {
  if (!NAME.test(def.name)) throw new Error(`invalid tool name: ${def.name}`);
  if (tools.has(def.name)) throw new Error(`duplicate tool: ${def.name}`);
  const clash = [...tools.keys()].find(n => mcpName(n) === mcpName(def.name));
  if (clash) throw new Error(`tool ${def.name} has the same MCP name as ${clash}`);
  tools.set(def.name, def as unknown as AnyTool);
}

// The risk a call is judged and audited at: the tool's own computation when it has one,
// else its static risk. A riskOf that throws is treated as high.
export function effectiveRisk(tool: AnyTool, input: Record<string, unknown>): ToolRisk {
  if (!tool.riskOf) return tool.risk;
  try {
    return tool.riskOf(input);
  } catch {
    return 'high';
  }
}

export function get(name: string): AnyTool | undefined {
  return tools.get(name);
}

// MCP tool names must match ^[a-zA-Z0-9_-]{1,64}$, so 'screen.shot' is exposed as 'screen_shot'.
export function mcpName(name: string): string {
  return name.replaceAll('.', '_');
}

export function getByAnyName(name: string): AnyTool | undefined {
  return tools.get(name) ?? [...tools.values()].find(t => mcpName(t.name) === name);
}

export function list(): AnyTool[] {
  return [...tools.values()];
}

export function listings(): ToolListing[] {
  return list().map(t => ({
    name: t.name,
    description: t.description,
    risk: t.risk,
    mcp_name: mcpName(t.name),
    inputSchema: z.toJSONSchema(t.input),
  }));
}

export function clearRegistry(): void {
  tools.clear();
}
