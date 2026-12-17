import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { one, many, update, parseJson, getSetting, setSetting } from '../db.js';
import type { RepoRow, ProjectRow } from '../db/rows.js';
import { DATA_DIR, RUNS_DIR } from '../env.js';
import { runClaude, resolveClaudeBin } from './claude.js';
import { runAs } from './builtinAgents.js';
import { asRecord, HttpError, nowIso, truncate } from '../util.js';

// MCP servers for Friday's agents. The machine's Claude setup and each
// repository's .mcp.json already name servers - Linear, Zendesk, a browser -
// and this decides, per project, which of them an agent may use and whether
// it may change anything through them. Nothing is reachable unless a project
// turns it on: every run gets a config of exactly the enabled servers and the
// CLI is told to load no other.
//
// "Read-only" is enforced by tool name where the server's tools are known
// (discovered once per server by asking a cheap session to list them):
// tools that read are pre-approved, the rest are refused outright. Until
// they are known the whole server is pre-approved and the agent is told not
// to write, which is the weaker of the two, and the settings page says so.

export interface McpServerConfig {
  type?: string;
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
}
export interface McpAvailable {
  name: string;
  source: string;
  config: McpServerConfig;
}
export interface McpSettings {
  enabled: string[];
  write: string[];
}
export type McpHealth = 'connected' | 'needs_auth' | 'failed' | 'unknown';
export interface McpServerStatus {
  name: string;
  source: string;
  transport: string;
  status: McpHealth;
  enabled: boolean;
  write: boolean;
  tools: { total: number; read: number; discovered_at: string } | null;
  discovering: boolean;
}
export interface RunMcp {
  configFile: string;
  allowedTools: string[];
  disallowedTools: string[];
}

// The shape of a `.claude.json` / `.mcp.json` file, as far as this module reads it.
interface McpConfigFile {
  mcpServers?: Record<string, McpServerConfig>;
}

const HEALTH_TTL_MS = 5 * 60 * 1000;
const READ_TOOL_RE =
  /^(get|list|search|read|fetch|find|query|extract|describe|show|view|count|check|lookup|browse)(_|$)/i;
const KNOWN: Record<string, string> = {
  linear: 'Linear: issues, projects, cycles, comments. An issue key like AI-123 is read with get_issue.',
  github: 'GitHub: repositories, issues, pull requests.',
  zendesk: 'Zendesk: support tickets and their conversations.',
  slack: 'Slack: channels and messages.',
  notion: 'Notion: pages and databases.',
  jira: 'Jira: issues and boards.',
  sentry: 'Sentry: errors and their stack traces.',
  'chrome-devtools': 'A live Chrome: open pages, click, read the console and the network.',
  playwright: 'A browser: open pages and drive them.',
};

// Where the Claude CLI keeps the machine's own server list.
export function claudeConfigFile(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  if (dir && fs.existsSync(path.join(dir, '.claude.json'))) return path.join(dir, '.claude.json');
  return path.join(os.homedir(), '.claude.json');
}

function serversIn(file: string, source: string): McpAvailable[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as McpConfigFile;
    const raw = parsed?.mcpServers;
    if (!raw || typeof raw !== 'object') return [];
    return Object.entries(raw).map(([name, config]) => ({ name, source, config: config ?? {} }));
  } catch {
    return [];
  }
}

export function machineServers(): McpAvailable[] {
  return serversIn(claudeConfigFile(), 'this machine');
}

// Every server a project could use: the machine's, then each repository's
// .mcp.json. A repository's entry wins over the machine's for the same name,
// since the repository is what the agent is working in.
export function available(projectId: number): McpAvailable[] {
  const byName = new Map<string, McpAvailable>();
  for (const s of machineServers()) byName.set(s.name, s);
  for (const r of many<Pick<RepoRow, 'name' | 'path'>>(
    'SELECT name, path FROM repos WHERE project_id = ? ORDER BY name',
    projectId,
  )) {
    for (const s of serversIn(path.join(r.path, '.mcp.json'), `repository ${r.name}`)) byName.set(s.name, s);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function settingsOf(projectId: number): McpSettings {
  const row = one<Pick<ProjectRow, 'mcp'>>('SELECT mcp FROM projects WHERE id = ?', projectId);
  const raw = parseJson<Partial<McpSettings> | null>(row?.mcp, null);
  const enabled = Array.isArray(raw?.enabled) ? raw.enabled.map(String) : [];
  const write = Array.isArray(raw?.write) ? raw.write.map(String).filter(n => enabled.includes(n)) : [];
  return { enabled, write };
}

export function saveSettings(projectId: number, raw: unknown): McpSettings {
  if (!one<Pick<ProjectRow, 'id'>>('SELECT id FROM projects WHERE id = ?', projectId))
    throw new HttpError(404, 'project not found');
  const names = new Set(available(projectId).map(s => s.name));
  const input = asRecord(raw);
  const enabledRaw: unknown[] = Array.isArray(input.enabled) ? input.enabled : [];
  const writeRaw: unknown[] = Array.isArray(input.write) ? input.write : [];
  const enabled = enabledRaw.map(String).filter(n => names.has(n));
  const write = writeRaw.map(String).filter(n => enabled.includes(n));
  const settings: McpSettings = { enabled: [...new Set(enabled)], write: [...new Set(write)] };
  update('projects', projectId, { mcp: JSON.stringify(settings) });
  // A server just switched on gets its tools discovered so read-only can be
  // enforced by name rather than by asking nicely.
  for (const s of available(projectId)) {
    if (settings.enabled.includes(s.name) && !toolsOf(s.name)) void discoverTools(s).catch(() => {});
  }
  return settings;
}

// ---------- health: what `claude mcp list` says ----------

let healthCache: { at: number; map: Map<string, McpHealth> } | null = null;
let healthPending: Promise<Map<string, McpHealth>> | null = null;

function parseHealth(text: string): Map<string, McpHealth> {
  const map = new Map<string, McpHealth>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([^:]+):\s.*?-\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    const verdict = m[2].toLowerCase();
    map.set(
      m[1].trim(),
      /connected/.test(verdict) && !/not connected|failed/.test(verdict)
        ? 'connected'
        : /auth/.test(verdict)
          ? 'needs_auth'
          : /fail|error/.test(verdict)
            ? 'failed'
            : 'unknown',
    );
  }
  return map;
}

export function health(opts: { refresh?: boolean; run?: () => Promise<string> } = {}): Promise<Map<string, McpHealth>> {
  if (!opts.refresh && healthCache && Date.now() - healthCache.at < HEALTH_TTL_MS)
    return Promise.resolve(healthCache.map);
  if (healthPending) return healthPending;
  const run =
    opts.run ??
    (() =>
      new Promise<string>(resolve => {
        execFile(
          resolveClaudeBin(),
          ['mcp', 'list'],
          { encoding: 'utf8', windowsHide: true, timeout: 45_000 },
          (_err, stdout, stderr) => resolve(`${stdout}\n${stderr}`),
        );
      }));
  healthPending = run()
    .then(text => {
      healthCache = { at: Date.now(), map: parseHealth(text) };
      return healthCache.map;
    })
    .finally(() => {
      healthPending = null;
    });
  return healthPending;
}

export function healthNow(): Map<string, McpHealth> {
  return healthCache?.map ?? new Map<string, McpHealth>();
}

// ---------- tools: discovered once per server ----------

interface ToolsRow {
  tools: string[];
  discovered_at: string;
}
const discovering = new Set<string>();
const toolsKey = (name: string) => `mcp_tools:${name}`;

export function toolsOf(name: string): ToolsRow | null {
  return parseJson<ToolsRow | null>(getSetting(toolsKey(name)), null);
}

export const isReadTool = (server: string, tool: string) => READ_TOOL_RE.test(tool.replace(`mcp__${server}__`, ''));

function writeConfigFile(file: string, servers: McpAvailable[]): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mcpServers: Record<string, McpServerConfig> = {};
  for (const s of servers) mcpServers[s.name] = s.config;
  fs.writeFileSync(file, JSON.stringify({ mcpServers }, null, 2));
  return file;
}

// Asks a cheap session with only this server what tools it has. The reply is
// names, one per line; anything that is not one of this server's tools is
// ignored. Cached until asked again.
export async function discoverTools(server: McpAvailable): Promise<string[]> {
  if (discovering.has(server.name)) throw new HttpError(400, `${server.name}'s tools are being discovered right now`);
  discovering.add(server.name);
  try {
    const configFile = writeConfigFile(
      path.join(DATA_DIR, 'mcp', `discover-${server.name.replace(/[^\w.-]+/g, '-')}.json`),
      [server],
    );
    const agent = runAs('mcp_discovery');
    const handle = runClaude({
      cwd: process.cwd(),
      outFile: path.join(RUNS_DIR, `mcp-discover-${server.name.replace(/[^\w.-]+/g, '-')}-${Date.now()}.jsonl`),
      prompt: `List the name of every tool you have available right now, one per line and nothing else. Do not call any tool.`,
      model: agent.model,
      effort: agent.effort,
      permissionMode: 'default',
      allowedTools: [],
      maxTurns: 2,
      timeoutMs: 2 * 60 * 1000,
      mcp: { configFile, allowedTools: [`mcp__${server.name}`], disallowedTools: [] },
    });
    const res = await handle.promise;
    if (!res.ok)
      throw new HttpError(
        502,
        `could not list ${server.name}'s tools: ${truncate(res.error ?? 'unknown failure', 200)}`,
      );
    const prefix = `mcp__${server.name}__`;
    // One name per line; a line that is not exactly one of this server's tool
    // names (a bullet is fine, prose is not) is ignored.
    const tools = [
      ...new Set(
        String(res.resultText ?? '')
          .split(/\r?\n/)
          .map(t =>
            t
              .trim()
              .replace(/^[-*]\s*/, '')
              .replace(/^`|`$/g, ''),
          )
          .filter(t => t.startsWith(prefix) && /^[\w-]+$/.test(t.slice(prefix.length))),
      ),
    ].sort();
    if (!tools.length) throw new HttpError(502, `${server.name} answered without any tool names`);
    setSetting(toolsKey(server.name), JSON.stringify({ tools, discovered_at: nowIso() } satisfies ToolsRow));
    return tools;
  } finally {
    discovering.delete(server.name);
  }
}

// ---------- what a project sees ----------

export function status(projectId: number): McpServerStatus[] {
  const settings = settingsOf(projectId);
  const h = healthNow();
  return available(projectId).map(s => {
    const t = toolsOf(s.name);
    return {
      name: s.name,
      source: s.source,
      transport: s.config.url
        ? `${(s.config.type ?? 'http').toUpperCase()} ${s.config.url}`
        : s.config.command
          ? `${s.config.command} ${(s.config.args ?? []).join(' ')}`.trim()
          : 'unknown',
      status: h.get(s.name) ?? 'unknown',
      enabled: settings.enabled.includes(s.name),
      write: settings.write.includes(s.name),
      tools: t
        ? {
            total: t.tools.length,
            read: t.tools.filter(n => isReadTool(s.name, n)).length,
            discovered_at: t.discovered_at,
          }
        : null,
      discovering: discovering.has(s.name),
    };
  });
}

// ---------- what a run gets ----------

// The servers this run may use, as the CLI takes them, and the paragraph
// that tells the agent they exist. `readOnly` forces read-only on every
// server (a judge never writes anywhere).
export function forRun(projectId: number, opts: { readOnly?: boolean } = {}): { mcp: RunMcp; prompt: string } | null {
  const settings = settingsOf(projectId);
  const servers = available(projectId).filter(s => settings.enabled.includes(s.name));
  if (!servers.length) return null;
  const configFile = writeConfigFile(path.join(DATA_DIR, 'mcp', `project-${projectId}.json`), servers);
  const allowedTools: string[] = [];
  const disallowedTools: string[] = [];
  const lines: string[] = [];
  for (const s of servers) {
    const mayWrite = !opts.readOnly && settings.write.includes(s.name);
    const known = toolsOf(s.name);
    if (mayWrite || !known) allowedTools.push(`mcp__${s.name}`);
    else {
      for (const t of known.tools) (isReadTool(s.name, t) ? allowedTools : disallowedTools).push(t);
    }
    const what = KNOWN[s.name.toLowerCase()] ?? `${s.name}: ${s.config.url ?? s.config.command ?? 'an MCP server'}.`;
    lines.push(
      `- ${s.name} (${mayWrite ? 'may change things' : 'read-only'}): ${what}${mayWrite ? '' : ' Do not create, edit or delete anything through it.'}`,
    );
  }
  const prompt = [
    '## Connected tools (MCP)',
    'These tools are available to you in this session, in addition to the built-in ones. Use them when the task refers to something they hold (an issue key, a ticket, a page) instead of guessing.',
    ...lines,
  ].join('\n');
  return { mcp: { configFile, allowedTools, disallowedTools }, prompt };
}
