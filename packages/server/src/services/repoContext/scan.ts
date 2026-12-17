import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { asRecord, str, truncate } from '../../util.js';

// The inventory scan: what a repository already carries for Claude Code - the
// CLAUDE.md/AGENTS.md/.claude/rules conventions, skills, commands, agents,
// hooks, permissions and MCP servers - read straight off disk. digest.ts turns
// the conventions into a written digest; manifest.ts reuses the file helpers
// below to find a repository's own interface files.

export interface Named {
  name: string;
  description: string;
  path: string;
}
export interface Inventory {
  conventions: { path: string; bytes: number }[]; // CLAUDE.md, AGENTS.md, .claude/CLAUDE.md, rules, other assistants' rule files
  nested_claude_md: number; // CLAUDE.md files in subdirectories, not read for the digest
  skills: Named[];
  commands: Named[];
  agents: (Named & { model: string | null; tools: string | null })[];
  hooks: { event: string; matcher: string | null; commands: number }[];
  hook_scripts: string[];
  permissions: { allow: number; deny: number };
  model: string | null;
  mcp_servers: string[];
  fingerprint: string; // every listed file's path, size and mtime
  conventions_hash: string; // the conventions' contents: the digest is redone only when this changes
}

export const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  'vendor',
  'target',
  '.dart_tool',
  'Pods',
]);

// Shared with manifest.ts, which walks the same trees looking for a different
// kind of file.
export const rel = (root: string, p: string) => path.relative(root, p).split(path.sep).join('/');
export const exists = (p: string) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};
export const listDir = (p: string) => {
  try {
    return fs.readdirSync(p, { withFileTypes: true });
  } catch {
    return [];
  }
};
const readHead = (p: string, bytes = 4_000) => {
  try {
    return fs.readFileSync(p, 'utf8').slice(0, bytes);
  } catch {
    return '';
  }
};

// The YAML front matter of a skill, command or agent file: the few keys they
// carry are flat "key: value" lines, so a real YAML parser is not needed.
function frontMatter(text: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out: Record<string, string> = {};
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

// The first heading or sentence of a file that has no front matter description.
function firstLine(text: string): string {
  const body = text.replace(/^---[\s\S]*?---\s*/, '');
  const line = body
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(l => l && !l.startsWith('```'));
  return truncate((line ?? '').replace(/^#+\s*/, ''), 160);
}

function named(root: string, file: string, fallbackName: string): Named {
  const fm = frontMatter(readHead(file));
  return {
    name: fm.name || fallbackName,
    description: truncate(fm.description || firstLine(readHead(file)), 200),
    path: rel(root, file),
  };
}

// Skills live as <name>/SKILL.md or as a flat <name>.md; both shapes are seen
// in the wild, and Claude Code reads both.
function skills(root: string, dir: string): Named[] {
  const out: Named[] = [];
  for (const e of listDir(dir)) {
    if (e.isDirectory()) {
      const f = path.join(dir, e.name, 'SKILL.md');
      if (exists(f)) out.push(named(root, f, e.name));
    } else if (e.isFile() && /\.md$/i.test(e.name) && e.name.toUpperCase() !== 'README.MD') {
      out.push(named(root, path.join(dir, e.name), e.name.replace(/\.md$/i, '')));
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function mdFiles(root: string, dir: string): Named[] {
  return listDir(dir)
    .filter(e => e.isFile() && /\.md$/i.test(e.name))
    .map(e => named(root, path.join(dir, e.name), e.name.replace(/\.md$/i, '')))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function countNestedClaudeMd(root: string): number {
  let n = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    for (const e of listDir(dir)) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), depth + 1);
      } else if (e.name === 'CLAUDE.md' && dir !== root) n++;
    }
  };
  walk(root, 0);
  return n;
}

function readSettings(file: string): {
  hooks: Inventory['hooks'];
  permissions: Inventory['permissions'];
  model: string | null;
} {
  const empty = { hooks: [], permissions: { allow: 0, deny: 0 }, model: null };
  if (!exists(file)) return empty;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return empty;
  }
  const s = asRecord(raw);
  const hooks: Inventory['hooks'] = [];
  for (const [event, groups] of Object.entries(asRecord(s.hooks))) {
    for (const g of Array.isArray(groups) ? groups : []) {
      const gr = asRecord(g);
      hooks.push({
        event,
        matcher: gr.matcher ? str(gr.matcher) : null,
        commands: Array.isArray(gr.hooks) ? gr.hooks.length : 0,
      });
    }
  }
  const permissions = asRecord(s.permissions);
  return {
    hooks,
    permissions: {
      allow: Array.isArray(permissions.allow) ? permissions.allow.length : 0,
      deny: Array.isArray(permissions.deny) ? permissions.deny.length : 0,
    },
    model: s.model ? str(s.model) : null,
  };
}

export function scan(root: string): Inventory {
  const dot = path.join(root, '.claude');
  const conventionFiles = [
    'CLAUDE.md',
    'AGENTS.md',
    '.claude/CLAUDE.md',
    'GEMINI.md',
    '.cursorrules',
    '.windsurfrules',
    '.github/copilot-instructions.md',
  ]
    .map(f => path.join(root, f))
    .filter(exists);
  for (const e of listDir(path.join(dot, 'rules')))
    if (e.isFile() && /\.md$/i.test(e.name)) conventionFiles.push(path.join(dot, 'rules', e.name));
  const conventions = conventionFiles.map(f => ({ path: rel(root, f), bytes: fs.statSync(f).size }));

  const settings = readSettings(path.join(dot, 'settings.json'));
  const agents = mdFiles(root, path.join(dot, 'agents')).map(a => {
    const fm = frontMatter(readHead(path.join(root, a.path)));
    return { ...a, model: fm.model || null, tools: fm.tools || null };
  });
  let mcp: string[] = [];
  try {
    const mcpConfig = asRecord(JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8')));
    mcp = Object.keys(asRecord(mcpConfig.mcpServers));
  } catch {
    /* none */
  }

  const inv: Omit<Inventory, 'fingerprint' | 'conventions_hash'> = {
    conventions,
    nested_claude_md: countNestedClaudeMd(root),
    skills: skills(root, path.join(dot, 'skills')),
    commands: mdFiles(root, path.join(dot, 'commands')),
    agents,
    hooks: settings.hooks,
    hook_scripts: listDir(path.join(dot, 'hooks'))
      .filter(e => e.isFile())
      .map(e => e.name)
      .sort(),
    permissions: settings.permissions,
    model: settings.model,
    mcp_servers: mcp.sort(),
  };

  // The fingerprint: every file the inventory came from, by path, size and mtime.
  const listed = [
    ...conventionFiles,
    path.join(dot, 'settings.json'),
    path.join(root, '.mcp.json'),
    ...[...inv.skills, ...inv.commands, ...inv.agents].map(n => path.join(root, n.path)),
    ...inv.hook_scripts.map(n => path.join(dot, 'hooks', n)),
  ]
    .filter(exists)
    .sort();
  const fp = crypto.createHash('sha1');
  for (const f of listed) {
    const st = fs.statSync(f);
    fp.update(`${rel(root, f)}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
  }
  const ch = crypto.createHash('sha1');
  for (const f of conventionFiles) ch.update(rel(root, f) + '\n' + fs.readFileSync(f).toString()).update('\n--\n');
  return { ...inv, fingerprint: fp.digest('hex'), conventions_hash: conventionFiles.length ? ch.digest('hex') : '' };
}

// The tooling, as the memory file and the designers list it.
export function toolingSection(inv: Inventory): string {
  const lines: string[] = [];
  const list = <T extends Named>(title: string, items: T[], extra?: (n: T) => string) => {
    if (!items.length) return;
    lines.push(`### ${title}`);
    for (const n of items) lines.push(`- ${n.name}${extra?.(n) ?? ''}: ${n.description || '(no description)'}`);
  };
  list('Skills (invoke by name)', inv.skills);
  list('Commands (slash commands)', inv.commands);
  list('Agents (subagents)', inv.agents, a => (a.model ? ` [${a.model}]` : ''));
  if (inv.hooks.length) {
    lines.push('### Hooks (run by Claude Code around tool calls)');
    for (const h of inv.hooks)
      lines.push(
        `- ${h.event}${h.matcher ? ` on ${h.matcher}` : ''}: ${h.commands} command${h.commands === 1 ? '' : 's'}`,
      );
  }
  if (inv.mcp_servers.length) lines.push(`### MCP servers\n- ${inv.mcp_servers.join(', ')}`);
  if (inv.permissions.allow || inv.permissions.deny)
    lines.push(
      `### Permissions\n- ${inv.permissions.allow} allowed, ${inv.permissions.deny} denied in .claude/settings.json${inv.model ? `; default model ${inv.model}` : ''}`,
    );
  return lines.join('\n');
}
