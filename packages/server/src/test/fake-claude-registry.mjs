// A stand-in for the Claude Code CLI that models the one thing the shared
// fake-claude.mjs leaves out: which tools the CLI actually hands the model.
//
// Captured from the installed CLI (claude -p --output-format stream-json
// --verbose --permission-mode default --allowedTools Read,Glob,Grep): the init
// line still reports Task, Bash, PowerShell, ScheduleWakeup, Workflow, Write, the
// rest of the registry and every connected MCP server's tools. `--allowedTools`
// is an auto-approve list, not a restriction; `--tools` narrows the built-ins and
// `--strict-mcp-config` (with no --mcp-config) drops the MCP servers. This fake
// applies exactly those rules to its own argv.
//
// What it then does is taken from the real editor transcripts on this machine
// (data/runs/task-draft-{13,23,31,32,34,41,52}.jsonl - every draft the wall clock
// killed):
//   full registry -> delegate the reading to a subagent (Agent), idle on
//                    ScheduleWakeup waiting for it, retry Bash calls that
//                    permission mode "default" denies, and never write a result.
//                    The parent's timeout is what ends the process.
//   read-only     -> one Grep, then the draft marker, in well under a second.
//
// The field failure is the model choosing to delegate, which it did in 19 of 58
// real drafts; this fake pins that choice so the failure is deterministic.
import fs from 'node:fs';

const argv = process.argv.slice(2);
const flagValue = name => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};
const toList = raw =>
  raw === null
    ? null
    : raw
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);

// The built-in registry the installed CLI reports when nothing narrows it.
const FULL_REGISTRY = [
  'Task',
  'Bash',
  'Edit',
  'Glob',
  'Grep',
  'ListAgents',
  'PowerShell',
  'Read',
  'ScheduleWakeup',
  'Skill',
  'ToolSearch',
  'WebFetch',
  'WebSearch',
  'Workflow',
  'Write',
];

// Whatever MCP servers the machine has connected come too, unless they are shut
// out; two of this machine's stand in for the seventy-odd the real init line lists.
const MCP_TOOLS = ['mcp__linear__list_issues', 'mcp__linear__save_issue'];

const narrowed = toList(flagValue('--tools'));
const approved = new Set(toList(flagValue('--allowedTools')) ?? []);
const permissionMode = flagValue('--permission-mode') ?? 'default';
// `--tools ''` means "no tools at all"; no `--tools` at all means the whole registry.
const builtins = narrowed === null ? FULL_REGISTRY : FULL_REGISTRY.filter(t => narrowed.includes(t));
const mcp = argv.includes('--strict-mcp-config') && !argv.includes('--mcp-config') ? [] : MCP_TOOLS;
const registry = [...builtins, ...mcp];

const sessionId = 'fake-registry-session-1';
const write = obj => process.stdout.write(JSON.stringify({ session_id: sessionId, ...obj }) + '\n');
const assistant = block => write({ type: 'assistant', message: { role: 'assistant', content: [block] } });
const toolUse = (name, input) =>
  assistant({ type: 'tool_use', id: `tu-${Math.random().toString(16).slice(2)}`, name, input });
const toolDenied = name =>
  write({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', is_error: true, content: `Permission to use ${name} has been denied.` }],
    },
  });

write({
  type: 'system',
  subtype: 'init',
  argv,
  tools: registry,
  permissionMode,
  cwd: process.cwd(),
  mcp_servers: mcp.length ? [{ name: 'linear', status: 'connected' }] : [],
});

// The prompt arrives as raw text on stdin (-p mode) and is closed straight away.
process.stdin.resume();
process.stdin.on('data', () => {});

const canDelegate = registry.includes('Task');
const canShell = registry.includes('Bash') || registry.includes('PowerShell');

if (canDelegate || canShell) {
  // The field pathology: hand the reading to a subagent, then wait on it.
  toolUse('Task', { description: 'Explore the repository', subagent_type: 'Explore' });
  write({ type: 'system', subtype: 'task_started', task_id: 'sub-1' });
  setTimeout(() => {
    toolUse('ScheduleWakeup', { delaySeconds: 60, noop: true, reason: 'waiting on the Explore agent before drafting' });
    write({ type: 'system', subtype: 'task_progress', task_id: 'sub-1' });
  }, 200);
  // ...and keep retrying shell commands the permission mode denies, which is how
  // the real transcripts spend the rest of their three minutes.
  let n = 0;
  setInterval(() => {
    n++;
    toolUse('Bash', { command: `git log --oneline -${n}`, description: 'read recent history' });
    if (!approved.has('Bash') && permissionMode === 'default') setTimeout(() => toolDenied('Bash'), 50);
    write({ type: 'system', subtype: 'task_progress', task_id: 'sub-1' });
  }, 2_000);
  // No result line is ever written: the parent kills this process on its deadline.
} else {
  toolUse('Grep', { pattern: 'login', output_mode: 'files_with_matches' });
  const draft = {
    title: 'Fix the login redirect loop',
    description:
      '## Context\nUsers bounce between /login and /.\n\n## Acceptance criteria\n- Signing in lands on the board.',
    priority: 'P2',
    workflow_id: null,
    repo_ids: [],
    label_ids: [],
  };
  setTimeout(() => {
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      total_cost_usd: 0.01,
      result: `Rewrote the draft.\n\nFRIDAY_TASK_DRAFT ${JSON.stringify(draft)}`,
    });
    process.exit(0);
  }, 50);
}

// Keep stdout flushed even when the parent kills us mid-write.
process.on('SIGTERM', () => {
  try {
    fs.fsyncSync(1);
  } catch {
    /* nothing to flush */
  }
  process.exit(1);
});
