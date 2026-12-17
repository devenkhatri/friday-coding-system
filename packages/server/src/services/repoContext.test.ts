import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { one, run as dbRun } from '../db.js';
import { makeProject, makeRepo as makeRepoRow, mockClaude } from '../test/fixtures.js';

// "Refresh repo memory": what a repository already carries for Claude, read
// into the project's memory as one synced file per repo.

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args), killTree: () => {} }));
const ctx = await import('./repoContext.js');
const memory = await import('./memory.js');

const made: string[] = [];
let projectId = 0;
let project: any;
let repoId = 0;
let repoDir = '';

// A repository with every kind of Claude file seen in the wild: conventions in
// three places, skills in both shapes, commands, agents, hooks, MCP servers.
function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-repo-'));
  made.push(dir);
  const w = (rel: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  };
  w('CLAUDE.md', '# Web app\n\nUse pnpm. Never commit to main.\n');
  w('AGENTS.md', 'Read CLAUDE.md first.\n');
  w('.claude/rules/testing.md', 'Every change ships with a test.\n');
  w('packages/api/CLAUDE.md', 'The api package.\n');
  w('node_modules/dep/CLAUDE.md', 'not ours\n');
  w(
    '.claude/skills/new-screen/SKILL.md',
    '---\nname: new-screen\ndescription: Scaffold a screen with styles and translations\nargument-hint: "[ScreenName]"\n---\n\nDo it.\n',
  );
  w(
    '.claude/skills/update-copy.md',
    '---\ndescription: Rewrite marketing copy in the house voice\nuser_invocable: true\n---\n\n# Update copy\n',
  );
  w(
    '.claude/commands/create-company.md',
    '---\ndescription: Create a company with full validation\n---\n\nRun the script.\n',
  );
  w(
    '.claude/agents/code-reviewer.md',
    '---\nname: code-reviewer\ndescription: Reviews changes for quality\ntools: Read, Grep\nmodel: sonnet\n---\n\nYou review.\n',
  );
  w('.claude/hooks/lint.sh', '#!/bin/sh\nnpm run lint\n');
  w(
    '.claude/settings.json',
    JSON.stringify({
      model: 'claude-sonnet-4-6',
      permissions: { allow: ['Read', 'Bash(npm test)'], deny: ['Bash(rm *)'] },
      hooks: {
        PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'sh .claude/hooks/lint.sh' }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'npm run build' }] }],
      },
    }),
  );
  w('.mcp.json', JSON.stringify({ mcpServers: { 'chrome-devtools': { command: 'npx' }, linear: { url: 'x' } } }));
  return dir;
}

// A repository with no Claude files at all - the digest-only tests above use
// makeRepo() for its full inventory; the role and manifest tests below want a
// bare checkout so a sync's only possible agent turn is the one under test.
function makeBareRepo(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-bare-'));
  made.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

const reply = (digest: string) => () => ({
  pid: 1,
  outFile: 'x',
  cancel: vi.fn(),
  promise: Promise.resolve({
    ok: true,
    sessionId: 's',
    costUsd: 0.04,
    resultText: `Read them.\nFRIDAY_REPO_DIGEST ${JSON.stringify({ digest })}`,
  }),
});
const untilSynced = () => vi.waitFor(() => assert.equal(ctx.isSyncing(projectId), false), { timeout: 10_000 });

beforeEach(() => {
  runClaude.mockReset();
  const pdir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-proj-'));
  made.push(pdir);
  projectId = makeProject({ dir: 'x', rootPath: pdir }).id;
  project = one<any>('SELECT * FROM projects WHERE id = ?', projectId);
  repoDir = makeRepo();
  // Role and manifest are Phase 1b/1c concerns of their own (below); a role is
  // preset here so the digest-only tests above them see exactly the agent
  // turns they always did, with no role guess or manifest generation folded in.
  repoId = makeRepoRow(projectId, { name: 'web.app', path: repoDir, role: 'web' }).id;
});
afterEach(() => {
  dbRun('DELETE FROM projects WHERE id = ?', projectId);
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test('the scan finds the conventions, both skill shapes, commands, agents, hooks, permissions and MCP servers, and skips node_modules', () => {
  const inv = ctx.scan(repoDir);
  assert.deepEqual(
    {
      conventions: inv.conventions.map(c => c.path),
      nested: inv.nested_claude_md,
      skills: inv.skills.map(s => [s.name, s.description]),
      commands: inv.commands.map(c => [c.name, c.description]),
      agents: inv.agents.map(a => [a.name, a.model, a.tools]),
      hooks: inv.hooks,
      scripts: inv.hook_scripts,
      permissions: inv.permissions,
      model: inv.model,
      mcp: inv.mcp_servers,
      fingerprinted: inv.fingerprint.length === 40 && inv.conventions_hash.length === 40,
    },
    {
      conventions: ['CLAUDE.md', 'AGENTS.md', '.claude/rules/testing.md'],
      nested: 1,
      skills: [
        ['new-screen', 'Scaffold a screen with styles and translations'],
        ['update-copy', 'Rewrite marketing copy in the house voice'],
      ],
      commands: [['create-company', 'Create a company with full validation']],
      agents: [['code-reviewer', 'sonnet', 'Read, Grep']],
      hooks: [
        { event: 'PostToolUse', matcher: 'Write|Edit', commands: 1 },
        { event: 'Stop', matcher: null, commands: 1 },
      ],
      scripts: ['lint.sh'],
      permissions: { allow: 2, deny: 1 },
      model: 'claude-sonnet-4-6',
      mcp: ['chrome-devtools', 'linear'],
      fingerprinted: true,
    },
  );
});

test('a sync writes one synced memory file per repo: the digest an agent wrote from the conventions, then the tooling', async () => {
  runClaude.mockImplementationOnce(reply('## Stack\n- pnpm, never commit to main'));
  ctx.startSync(projectId);
  assert.equal(ctx.isSyncing(projectId), true);
  await untilSynced();

  const file = memory.listFiles('project', project).find(f => f.name === 'Repo web-app - synced.md');
  const st = ctx.status(projectId);
  const prompt = String(runClaude.mock.calls[0][0].prompt);
  assert.deepEqual(
    {
      ranWhere: [runClaude.mock.calls[0][0].cwd, runClaude.mock.calls[0][0].permissionMode],
      toldFiles: /- CLAUDE.md \(\d+ bytes\)/.test(prompt) && /- \.claude\/rules\/testing\.md/.test(prompt),
      file: {
        synced: !!file && /<!-- synced from repository "web.app"/.test(file.content),
        digest:
          !!file &&
          /## Conventions\nFrom CLAUDE.md, AGENTS.md, .claude\/rules\/testing.md \(plus 1 nested CLAUDE.md the agent reads in place\)\.\n\n## Stack\n- pnpm, never commit to main/.test(
            file.content,
          ),
        tooling:
          !!file &&
          /### Skills \(invoke by name\)\n- new-screen: Scaffold a screen/.test(file.content) &&
          /### Hooks .*\n- PostToolUse on Write\|Edit: 1 command\n- Stop: 1 command/.test(file.content) &&
          /### MCP servers\n- chrome-devtools, linear/.test(file.content),
      },
      status: {
        running: st.running,
        stale: st.repos[0].stale,
        synced: !!st.repos[0].synced_at,
        skills: st.repos[0].inventory?.skills.length,
        cost: st.repos[0].cost_usd,
        error: st.repos[0].error,
      },
      designers: /## web.app\n### Skills/.test(ctx.toolingForPrompt(projectId)),
    },
    {
      ranWhere: [repoDir, 'default'],
      toldFiles: true,
      file: { synced: true, digest: true, tooling: true },
      status: { running: false, stale: false, synced: true, skills: 2, cost: 0.04, error: null },
      designers: true,
    },
  );
});

test('a second sync after a skill was added rewrites the tooling without a new digest; changing the conventions asks for one', async () => {
  runClaude.mockImplementation(reply('digest one'));
  ctx.startSync(projectId);
  await untilSynced();
  fs.writeFileSync(path.join(repoDir, '.claude', 'skills', 'deploy.md'), '---\ndescription: Ship it\n---\n');
  assert.equal(ctx.status(projectId).repos[0].stale, true, 'a new skill makes the repo stale');
  ctx.startSync(projectId);
  await untilSynced();
  const after = memory.listFiles('project', project).find(f => f.name === 'Repo web-app - synced.md')!.content;
  assert.deepEqual(
    {
      agentTurns: runClaude.mock.calls.length,
      hasDeploy: /- deploy: Ship it/.test(after),
      digestKept: /digest one/.test(after),
    },
    { agentTurns: 1, hasDeploy: true, digestKept: true },
  );

  fs.appendFileSync(path.join(repoDir, 'CLAUDE.md'), '\nAlso: use tabs.\n');
  runClaude.mockImplementation(reply('digest two'));
  ctx.startSync(projectId);
  await untilSynced();
  const again = memory.listFiles('project', project).find(f => f.name === 'Repo web-app - synced.md')!.content;
  assert.deepEqual(
    { agentTurns: runClaude.mock.calls.length, digest: /digest two/.test(again) },
    { agentTurns: 2, digest: true },
  );
});

test('a repo with no Claude files still gets its file, without an agent turn, and a failed digest keeps the last one and says so', async () => {
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-bare-'));
  made.push(bare);
  const bareId = makeRepoRow(projectId, { name: 'bare', path: bare, role: 'other' }).id;
  ctx.startSync(projectId, bareId);
  await untilSynced();
  const file = memory.listFiles('project', project).find(f => f.name === 'Repo bare - synced.md')!;
  assert.deepEqual(
    { turns: runClaude.mock.calls.length, says: /has no CLAUDE.md, AGENTS.md or rules yet/.test(file.content) },
    { turns: 0, says: true },
  );

  runClaude.mockImplementationOnce(() => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({ ok: false, error: 'rate limited', costUsd: 0 }),
  }));
  ctx.startSync(projectId, repoId);
  await untilSynced();
  const st = ctx.status(projectId).repos.find(r => r.repo_id === repoId)!;
  assert.match(st.error ?? '', /the digest failed: rate limited/);
  assert.equal(st.inventory?.skills.length, 2, 'the inventory still landed');
});

test('synced files are named for the memory rule, recognised by their suffix, and a sync refuses to overlap', () => {
  assert.equal(ctx.memoryName({ name: 'zt-valuation.backend' }), 'Repo zt-valuation-backend - synced');
  assert.equal(ctx.isSyncedName('Repo web - synced.md'), true);
  assert.equal(ctx.isSyncedName('lessons.md'), false);
  runClaude.mockImplementation(() => ({ pid: 1, outFile: 'x', cancel: vi.fn(), promise: new Promise(() => {}) }));
  ctx.startSync(projectId);
  assert.throws(() => ctx.startSync(projectId), /being synced right now/);
});

// ---------- Phase 1b: role inference ----------

test('a repo with no role gets one proposed by a read-only agent, naming its consumes by the sibling repos it was told about; a role once written is never revisited', async () => {
  const dir = makeBareRepo();
  const id = makeRepoRow(projectId, { name: 'orders.api', path: dir }).id;
  runClaude.mockImplementationOnce(() => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({
      ok: true,
      sessionId: 's',
      costUsd: 0.01,
      resultText: `Looked at the manifests.\nFRIDAY_REPO_ROLE ${JSON.stringify({ role: 'backend', consumes: ['web.app'] })}`,
    }),
  }));
  ctx.startSync(projectId, id);
  await untilSynced();

  const row = one<any>('SELECT * FROM repos WHERE id = ?', id);
  assert.deepEqual(
    {
      turns: runClaude.mock.calls.length,
      role: row.role,
      roleSource: row.role_source,
      consumes: JSON.parse(row.consumes),
      ranWhere: runClaude.mock.calls[0][0].cwd,
    },
    { turns: 1, role: 'backend', roleSource: 'proposed', consumes: [repoId], ranWhere: dir },
  );

  // The role is on the row now, proposed or not - a later sync never asks again.
  runClaude.mockImplementationOnce(() => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({
      ok: true,
      sessionId: 's',
      costUsd: 0,
      resultText: `FRIDAY_REPO_ROLE ${JSON.stringify({ role: 'web', consumes: [] })}`,
    }),
  }));
  ctx.startSync(projectId, id);
  await untilSynced();
  const again = one<any>('SELECT * FROM repos WHERE id = ?', id);
  assert.deepEqual({ role: again.role, turnsSoFar: runClaude.mock.calls.length }, { role: 'backend', turnsSoFar: 1 });
});

test('a role guess that fails, or comes back without a valid role, leaves the repo unclassified and is recorded in error without failing the sync', async () => {
  const dir = makeBareRepo();
  const id = makeRepoRow(projectId, { name: 'orders.api', path: dir }).id;
  runClaude.mockImplementationOnce(() => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({ ok: false, error: 'rate limited', costUsd: 0 }),
  }));
  ctx.startSync(projectId, id);
  await untilSynced();
  const row = one<any>('SELECT * FROM repos WHERE id = ?', id);
  const st = ctx.status(projectId).repos.find(r => r.repo_id === id)!;
  assert.deepEqual(
    { role: row.role, error: /role: the role guess failed: rate limited/.test(st.error ?? '') },
    { role: null, error: true },
  );
});

// ---------- Phase 1c: the interface manifest ----------

test('the interface file list is scoped to a role: routes for a backend, api/client/service files for a web or mobile app, entry points for a library, and nothing for infra, other or no role at all', () => {
  const dir = makeBareRepo({
    'src/routes/orders.ts': 'export const router = 1;\n',
    'src/routes/orders.test.ts': 'test file, excluded\n',
    'src/controllers/usersController.ts': 'export class UsersController {}\n',
    'src/utils/format.ts': 'export const fmt = 1;\n',
    'node_modules/dep/routes.ts': 'not ours\n',
    'src/api/client.ts': 'export const client = 1;\n',
    'src/services/authService.ts': 'export const authService = 1;\n',
    'package.json': JSON.stringify({ main: 'dist/index.js', module: 'src/index.ts' }),
    'src/index.ts': 'export const lib = 1;\n',
    'dist/index.js': 'compiled output, excluded\n',
  });
  const relOf = (f: string) => path.relative(dir, f).split(path.sep).join('/');
  assert.deepEqual(
    {
      backend: ctx.manifestFiles(dir, 'backend').files.map(relOf).sort(),
      web: ctx.manifestFiles(dir, 'web').files.map(relOf).sort(),
      library: ctx.manifestFiles(dir, 'library').files.map(relOf).sort(),
      infra: ctx.manifestFiles(dir, 'infra').files,
      noRole: ctx.manifestFiles(dir, null).files,
    },
    {
      backend: ['src/controllers/usersController.ts', 'src/routes/orders.ts'],
      web: ['src/api/client.ts', 'src/services/authService.ts'],
      library: ['package.json', 'src/index.ts'],
      infra: [],
      noRole: [],
    },
  );
});

test('the interface manifest is written from the marker, capped at 2,500 characters, regenerated only once its files change, and reported by status()', async () => {
  const dir = makeBareRepo({ 'src/routes/orders.ts': 'export const router = 1;\n' });
  const id = makeRepoRow(projectId, { name: 'orders.api', path: dir, role: 'backend' }).id;
  const longManifest = 'routes:\n' + '- GET /orders - none - Order[]\n'.repeat(200);
  assert.ok(
    longManifest.length > 2_500,
    'the fixture manifest must actually need truncating for this test to mean anything',
  );
  runClaude.mockImplementationOnce(() => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({
      ok: true,
      sessionId: 's',
      costUsd: 0.02,
      resultText: `Read the routes.\nFRIDAY_REPO_MANIFEST ${JSON.stringify({ manifest: longManifest })}`,
    }),
  }));
  ctx.startSync(projectId, id);
  await untilSynced();

  const row = ctx.getRow(id)!;
  const st = ctx.status(projectId).repos.find(r => r.repo_id === id)!;
  // Same backstop as the conventions digest: truncated well short of the raw
  // reply, with a little slack past the target for the "...[truncated]" marker.
  const cap = ctx.MAX_MANIFEST_CHARS + 200 + ' ...[truncated]'.length;
  assert.deepEqual(
    {
      turns: runClaude.mock.calls.length,
      capped: (row.manifest ?? '').length <= cap && (row.manifest ?? '').length < longManifest.length,
      startsRight: (row.manifest ?? '').startsWith('routes:'),
      hashed: row.manifest_hash.length === 40,
      manifestAt: st.manifest_at,
    },
    { turns: 1, capped: true, startsRight: true, hashed: true, manifestAt: row.synced_at },
  );

  // Nothing about the interface files changed: a second sync costs no agent turn.
  ctx.startSync(projectId, id);
  await untilSynced();
  assert.equal(runClaude.mock.calls.length, 1, 'an unchanged manifest_hash is not regenerated');
});

test('a failed manifest agent keeps the previous manifest, and its hash, so the next sync retries', async () => {
  const dir = makeBareRepo({ 'src/routes/orders.ts': 'v1\n' });
  const id = makeRepoRow(projectId, { name: 'orders.api', path: dir, role: 'backend' }).id;
  runClaude.mockImplementationOnce(() => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({
      ok: true,
      sessionId: 's',
      costUsd: 0.01,
      resultText: `FRIDAY_REPO_MANIFEST ${JSON.stringify({ manifest: 'routes:\n- GET /orders - none - Order[]' })}`,
    }),
  }));
  ctx.startSync(projectId, id);
  await untilSynced();
  const before = ctx.getRow(id)!;
  assert.ok(before.manifest, 'the first sync wrote a manifest');

  fs.writeFileSync(path.join(dir, 'src', 'routes', 'orders.ts'), 'v2, enough of a change to move the hash\n');
  runClaude.mockImplementationOnce(() => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({ ok: false, error: 'rate limited', costUsd: 0 }),
  }));
  ctx.startSync(projectId, id);
  await untilSynced();
  const after = ctx.getRow(id)!;
  assert.deepEqual(
    {
      manifest: after.manifest,
      hashKept: after.manifest_hash === before.manifest_hash,
      error: /manifest: the manifest failed: rate limited/.test(after.error ?? ''),
    },
    { manifest: before.manifest, hashKept: true, error: true },
  );
});

test('status() reports manifest_at as null until a repo has an interface manifest', () => {
  const st = ctx.status(projectId).repos.find(r => r.repo_id === repoId)!;
  assert.equal(st.manifest_at, null);
});
