import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { insert, run as dbRun, setSetting } from '../db.js';
import { nowIso, HttpError } from '../util.js';

// MCP servers for a project's agents: found on the machine and in the
// repositories, turned on per project, read-only unless said otherwise, and
// handed to a run as a config of exactly those servers.

const runClaude = vi.fn();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
  resolveClaudeBin: () => 'claude',
}));
const mcp = await import('./mcp.js');

const made: string[] = [];
let projectId = 0;
let repoDir = '';
const configDir = process.env.CLAUDE_CONFIG_DIR!;

beforeEach(() => {
  runClaude.mockReset();
  fs.writeFileSync(
    path.join(configDir, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        linear: { type: 'http', url: 'https://mcp.linear.app/mcp' },
        zendesk: { type: 'http', url: 'https://x.zendesk.com/api/mcp' },
      },
    }),
  );
  projectId = insert('projects', { name: `p-${Math.random().toString(36).slice(2)}`, dir: 'x', created_at: nowIso() });
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-mcp-'));
  made.push(repoDir);
  fs.writeFileSync(
    path.join(repoDir, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        'chrome-devtools': { command: 'npx', args: ['chrome-devtools-mcp'] },
        linear: { type: 'http', url: 'https://mcp.linear.app/mcp', headers: { 'X-Team': 'web' } },
      },
    }),
  );
  insert('repos', {
    project_id: projectId,
    name: 'web',
    path: repoDir,
    default_branch: 'main',
    has_remote: 0,
    created_at: nowIso(),
  });
  dbRun("DELETE FROM settings WHERE key LIKE 'mcp_tools:%'");
});
afterEach(() => {
  dbRun('DELETE FROM projects WHERE id = ?', projectId);
  fs.rmSync(path.join(configDir, '.claude.json'), { force: true });
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("the machine's servers and the repositories' .mcp.json are one list, the repository winning a shared name", () => {
  const list = mcp.available(projectId);
  assert.deepEqual(
    list.map(s => [s.name, s.source]),
    [
      ['chrome-devtools', 'repository web'],
      ['linear', 'repository web'],
      ['zendesk', 'this machine'],
    ],
  );
  assert.deepEqual(list[1].config.headers, { 'X-Team': 'web' });
});

test('nothing is enabled until the project says so; then the run gets a config of exactly those servers, read-only by name once the tools are known', () => {
  assert.equal(mcp.forRun(projectId), null);
  setSetting(
    'mcp_tools:linear',
    JSON.stringify({
      tools: [
        'mcp__linear__get_issue',
        'mcp__linear__list_issues',
        'mcp__linear__create_issue',
        'mcp__linear__delete_comment',
      ],
      discovered_at: nowIso(),
    }),
  );
  const settings = mcp.saveSettings(projectId, {
    enabled: ['linear', 'zendesk', 'nope'],
    write: ['zendesk', 'linear-not-enabled'],
  });
  assert.deepEqual(settings, { enabled: ['linear', 'zendesk'], write: ['zendesk'] });

  const run = mcp.forRun(projectId)!;
  const written = JSON.parse(fs.readFileSync(run.mcp.configFile, 'utf8'));
  assert.deepEqual(
    {
      servers: Object.keys(written.mcpServers),
      linearHeaders: written.mcpServers.linear.headers,
      allowed: run.mcp.allowedTools,
      disallowed: run.mcp.disallowedTools,
      told:
        /- linear \(read-only\): Linear: issues.*Do not create, edit or delete anything through it\./.test(
          run.prompt,
        ) && /- zendesk \(may change things\)/.test(run.prompt),
    },
    {
      servers: ['linear', 'zendesk'],
      linearHeaders: { 'X-Team': 'web' },
      allowed: ['mcp__linear__get_issue', 'mcp__linear__list_issues', 'mcp__zendesk'],
      disallowed: ['mcp__linear__create_issue', 'mcp__linear__delete_comment'],
      told: true,
    },
  );

  // A judge is read-only everywhere, whatever the project allows.
  const judge = mcp.forRun(projectId, { readOnly: true })!;
  assert.deepEqual(
    [judge.mcp.allowedTools.includes('mcp__zendesk'), /zendesk \(read-only\)/.test(judge.prompt)],
    [true, true],
  );

  const st = mcp.status(projectId);
  assert.deepEqual(
    st.map(s => [s.name, s.enabled, s.write, s.tools?.total ?? null, s.tools?.read ?? null]),
    [
      ['chrome-devtools', false, false, null, null],
      ['linear', true, false, 4, 2],
      ['zendesk', true, true, null, null],
    ],
  );
});

test("discovering a server's tools asks a session with only that server, keeps the names, and enabling a server discovers it", async () => {
  runClaude.mockImplementation(() => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({
      ok: true,
      sessionId: 's',
      costUsd: 0.01,
      resultText:
        'Read\nmcp__linear__get_issue\n- mcp__linear__create_issue\nmcp__other__thing\nmcp__linear__list issues\n',
    }),
  }));
  const tools = await mcp.discoverTools(mcp.available(projectId).find(s => s.name === 'linear')!);
  const call = runClaude.mock.calls[0][0];
  assert.deepEqual(
    {
      tools,
      model: call.model,
      builtins: call.allowedTools,
      onlyThis: Object.keys(JSON.parse(fs.readFileSync(call.mcp.configFile, 'utf8')).mcpServers),
      preapproved: call.mcp.allowedTools,
      kept: mcp.toolsOf('linear')?.tools,
    },
    {
      tools: ['mcp__linear__create_issue', 'mcp__linear__get_issue'],
      model: 'haiku',
      builtins: [],
      onlyThis: ['linear'],
      preapproved: ['mcp__linear'],
      kept: ['mcp__linear__create_issue', 'mcp__linear__get_issue'],
    },
  );

  runClaude.mockClear();
  mcp.saveSettings(projectId, { enabled: ['zendesk'], write: [] });
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));
  assert.deepEqual(runClaude.mock.calls[0][0].mcp.allowedTools, ['mcp__zendesk']);
});

test('a server that answers without tool names is an error, and health is read from what the CLI says', async () => {
  runClaude.mockImplementation(() => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({ ok: true, sessionId: 's', costUsd: 0, resultText: 'I have no tools.' }),
  }));
  await assert.rejects(
    mcp.discoverTools(mcp.available(projectId).find(s => s.name === 'linear')!),
    (e: any) => e instanceof HttpError && /without any tool names/.test(e.message),
  );

  const map = await mcp.health({
    refresh: true,
    run: async () =>
      [
        'Checking MCP server health…',
        '',
        'claude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 - ! Needs authentication',
        'linear: https://mcp.linear.app/mcp (HTTP) - ✔ Connected',
        'zendesk: https://x.zendesk.com/api/mcp (HTTP) - ✘ Failed to connect',
      ].join('\n'),
  });
  assert.deepEqual(
    [map.get('linear'), map.get('zendesk'), map.get('claude.ai Gmail')],
    ['connected', 'failed', 'needs_auth'],
  );
  assert.equal(mcp.status(projectId).find(s => s.name === 'linear')?.status, 'connected');
});
