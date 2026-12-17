import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { insert, one, run as exec } from '../db.js';
import type { ClaudeResult } from './claude.js';
import * as docs from './docs.js';
import * as portability from './portability/index.js';
import { concludeTask } from './runner/finalize.js';
import { contextBlocks } from './runner/prompts.js';
import { getRun, getStages } from './runner/state.js';
import { foldForStaging, splitHandoffs, MAX_HANDOFF_CHARS, STAGING_BUDGET } from './handoffs.js';
import { log } from '../log.js';
import { cleanupProject, makeOwner, makeProject, makeRepo, makeRun, makeTask, mockClaude } from '../test/fixtures.js';

const runClaude = mockClaude();
// Wraps the real docs service so one test can make the document write fail.
let failDocUpdate = false;
vi.mock('./docs.js', async importOriginal => {
  const real = await importOriginal<typeof import('./docs.js')>();
  return {
    ...real,
    update: (...args: Parameters<typeof real.update>) => {
      if (failDocUpdate) throw new Error('disk full');
      return real.update(...args);
    },
  };
});
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

function reply(result: Partial<ClaudeResult>) {
  runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: true, ...result }), cancel: vi.fn() });
}
const marker = (text: string) => `Done.\nFRIDAY_HANDOFF ${JSON.stringify({ text })}`;

const WF = { name: 'Feature', description: '', stages: [], finalize: { commit: true, pr: 'auto' }, reflection: false };
let ownerId = 0;
let projectId = 0;
let repoId = 0;
let umbrellaId = 0;
let planDocId = 0;
let worktree = '';
const extraProjects: number[] = [];

const stage = (id: string, title: string, summary: string) => ({
  id,
  title,
  status: 'done',
  summary,
  session_id: null,
  attempts: 1,
  model: 'sonnet',
});

function child(title: string, summaries: string[]): { taskId: number; runId: number } {
  const taskId = makeTask(projectId, { title, status: 'running', parentId: umbrellaId, createdBy: ownerId }).id;
  const r = makeRun(taskId, projectId, repoId, {
    status: 'running',
    stages: summaries.map((s, i) => stage(`s${i}`, `Stage ${i}`, s)),
    worktree,
    startedBy: ownerId,
  });
  exec('UPDATE runs SET diff_stat = ? WHERE id = ?', ' src/a.ts | 3 +++', r.id);
  return { taskId, runId: r.id };
}

const planText = () => docs.readText(docs.get(planDocId)!);
const statusOf = (taskId: number) => one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', taskId)!.status;

beforeEach(() => {
  runClaude.mockReset();
  failDocUpdate = false;
  ownerId = makeOwner().id;
  projectId = makeProject({ owner: ownerId, onDisk: true }).id;
  repoId = makeRepo(projectId).id;
  umbrellaId = makeTask(projectId, { title: 'The feature', status: 'running', createdBy: ownerId }).id;
  const plan = docs.createNote(projectId, {
    title: 'Feature plan',
    content: '# Plan\n\nBuild A then B.\n',
    userId: ownerId,
    kind: 'plan',
  });
  docs.setUmbrella(plan.id, umbrellaId);
  planDocId = plan.id;
  worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-handoff-'));
});

afterEach(() => {
  for (const id of [projectId, ...extraProjects.splice(0)]) {
    docs.removeAllForProject(id);
    cleanupProject(id);
  }
  fs.rmSync(worktree, { recursive: true, force: true });
});

test('a concluded child appends one bounded handoff section to the plan document', async () => {
  const c = child('Build A', ['made the parser']);
  reply({ resultText: marker(`**Changed**\n${'x'.repeat(4000)}`) });
  concludeTask(c.runId);
  await vi.waitFor(() => assert.match(planText(), /## Handoffs/));
  const text = planText();
  assert.ok(text.startsWith('# Plan\n\nBuild A then B.'), 'the plan is untouched');
  const parts = splitHandoffs(text)!;
  assert.equal(parts.entries.length, 1);
  assert.match(parts.entries[0], /^### Handoff: .*Build A/);
  const body = parts.entries[0].split('\n').slice(2).join('\n');
  assert.ok(body.length <= MAX_HANDOFF_CHARS);
  assert.equal(runClaude.mock.calls[0][0].model, 'haiku');
  assert.match(runClaude.mock.calls[0][0].prompt, /made the parser/);
  assert.match(runClaude.mock.calls[0][0].prompt, /src\/a\.ts/);
});

test("concluding again replaces that task's entry instead of adding a second", async () => {
  const c = child('Build A', ['one']);
  reply({ resultText: marker('**Changed**\nfirst') });
  concludeTask(c.runId);
  await vi.waitFor(() => assert.match(planText(), /first/));
  reply({ resultText: marker('**Changed**\nsecond') });
  concludeTask(c.runId);
  await vi.waitFor(() => assert.match(planText(), /second/));
  assert.equal(splitHandoffs(planText())!.entries.length, 1);
  assert.doesNotMatch(planText(), /first/);
});

test('a failing agent appends the stage summaries verbatim and never blocks the conclusion', async () => {
  const c = child('Build A', ['made the parser', 'wired the route']);
  runClaude.mockImplementationOnce(() => {
    throw new Error('boom');
  });
  concludeTask(c.runId);
  assert.equal(statusOf(c.taskId), 'review');
  await vi.waitFor(() => assert.match(planText(), /made the parser/));
  assert.match(planText(), /wired the route/);
});

test('a failure writing the document is logged and skipped, the task still concludes', async () => {
  const c = child('Build A', ['x']);
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
  reply({ resultText: marker('**Changed**\nx') });
  failDocUpdate = true;
  try {
    concludeTask(c.runId);
    assert.equal(statusOf(c.taskId), 'review');
    await vi.waitFor(() => assert.ok(warn.mock.calls.some(call => /skipped/.test(String(call[0])))));
  } finally {
    warn.mockRestore();
  }
});

test('an umbrella with no plan document gets a plan note holding the handoff', async () => {
  docs.setUmbrella(planDocId, null);
  const c = child('Build A', ['x']);
  reply({ resultText: marker('**Changed**\nbare') });
  concludeTask(c.runId);
  await vi.waitFor(() => assert.equal(docs.plansForUmbrella(umbrellaId).length, 1));
  const made = docs.plansForUmbrella(umbrellaId)[0];
  assert.notEqual(made.id, planDocId);
  assert.match(docs.readText(made), /bare/);
});

test("a person's edit survives later handoffs, and their own sections after the handoffs stay put", async () => {
  const a = child('Build A', ['a']);
  reply({ resultText: marker('**Changed**\nfrom A') });
  concludeTask(a.runId);
  await vi.waitFor(() => assert.match(planText(), /from A/));
  const edited = planText().replace('Build A then B.', 'Build A, then B, then C.') + '\n## Notes\n\nmine\n';
  docs.update(planDocId, { content: edited }, ownerId);
  const b = child('Build B', ['b']);
  reply({ resultText: marker('**Changed**\nfrom B') });
  concludeTask(b.runId);
  await vi.waitFor(() => assert.match(planText(), /from B/));
  const text = planText();
  assert.match(text, /Build A, then B, then C\./);
  assert.match(text, /from A/);
  assert.match(text, /## Notes\n\nmine/);
  assert.ok(text.indexOf('from B') < text.indexOf('## Notes'));
});

function bigDoc(n: number): string {
  const entries = Array.from(
    { length: n },
    (_, i) => `### Handoff: T-${i} Task ${i} <!-- handoff:${i} -->\n\n**Changed**\nchange ${i} ${'y'.repeat(1400)}`,
  );
  return `# Plan\n\nThe plan.\n\n## Handoffs\n\n${entries.join('\n\n')}\n`;
}

test('fold budget: the plan is kept, the oldest handoffs fold to one line first', () => {
  const text = bigDoc(20);
  assert.ok(text.length > STAGING_BUDGET);
  const folded = foldForStaging(text);
  assert.ok(folded.length <= STAGING_BUDGET);
  assert.match(folded, /^# Plan\n\nThe plan\./);
  const lines = folded.split('\n');
  assert.ok(
    lines.some(l => l.startsWith('- T-0 Task 0:')),
    'oldest folded to a line',
  );
  assert.ok(
    !folded.includes('y'.repeat(200)) || folded.includes('change 19 ' + 'y'.repeat(200)),
    'the folded body is cut',
  );
  assert.equal(folded.split('y'.repeat(200)).length - 1, 15 * 7, 'the newest 15 kept whole, the oldest 5 folded');
  assert.ok(folded.includes('### Handoff: T-19 Task 19'), 'newest kept whole');
  assert.ok(folded.includes('change 19 y'));
  assert.equal(foldForStaging('# Plan\n\nshort\n'), '# Plan\n\nshort\n');
});

test('a plan that alone exceeds the budget is delivered whole', () => {
  const big = 'p'.repeat(STAGING_BUDGET + 10);
  const text = `# Plan\n\n${big}\n\n## Handoffs\n\n### Handoff: T Task <!-- handoff:1 -->\n\nbody\n`;
  assert.ok(foldForStaging(text).startsWith(`# Plan\n\n${big}`));
});

test('staging gives a child the folded plan document, and the stored one stays whole', () => {
  docs.update(planDocId, { content: bigDoc(20) }, ownerId);
  const t = makeTask(projectId, { title: 'Next', status: 'running', parentId: umbrellaId, createdBy: ownerId }).id;
  insert('task_repos', { task_id: t, repo_id: repoId });
  const r = makeRun(t, projectId, repoId, {
    status: 'running',
    stages: [stage('s', 'S', '')],
    worktree,
    workflowDef: WF,
  });
  const run = getRun(r.id)!;
  const blocks = contextBlocks(run, getStages(run), run.branch, 's', {});
  assert.ok(blocks.some(b => /Do not redo what a handoff says is done/.test(b)));
  const staged = fs.readFileSync(path.join(worktree, '.friday', 'docs', 'feature-plan.md'), 'utf8');
  assert.ok(staged.length <= STAGING_BUDGET);
  assert.ok(planText().length > STAGING_BUDGET);
});

test('a plain task with no umbrella is staged as before', () => {
  const t = makeTask(projectId, { title: 'Plain', status: 'running', createdBy: ownerId }).id;
  const r = makeRun(t, projectId, repoId, {
    status: 'running',
    stages: [stage('s', 'S', '')],
    worktree,
    workflowDef: WF,
  });
  const run = getRun(r.id)!;
  const blocks = contextBlocks(run, getStages(run), run.branch, 's', {});
  assert.ok(!blocks.some(b => /handoff/i.test(b)));
  assert.ok(!fs.existsSync(path.join(worktree, '.friday', 'docs')));
});

test('export carries the plan document with its handoffs and import restores them', async () => {
  const c = child('Build A', ['a']);
  reply({ resultText: marker('**Changed**\nround trip') });
  concludeTask(c.runId);
  await vi.waitFor(() => assert.match(planText(), /round trip/));
  const payload = portability.exportTask(umbrellaId).payload;
  const target = makeProject({ owner: ownerId }).id;
  extraProjects.push(target);
  const res = portability.importTask(target, payload, portability.suggestMapping(target, payload), ownerId);
  assert.ok(res.task_id);
  const restored = docs.bySlug(target, 'feature-plan')!;
  assert.equal(docs.readText(restored), planText());
});
