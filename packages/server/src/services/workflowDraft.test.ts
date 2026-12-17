import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { insert, one, run as dbRun } from '../db.js';
import { nowIso, HttpError } from '../util.js';
import * as docs from './docs.js';

// "Describe it": an agent drafts a whole workflow from a sentence. The draft is
// a row the page watches, validated before the human sees it, and named so it
// can be saved without a clash.

const runClaude = vi.fn();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args), killTree: () => {} }));
const drafts = await import('./workflowDraft.js');

const YAML = `name: Docs change
description: For documentation-only changes that need a human look before they land.
stages:
  - id: draft
    title: Draft
    model: sonnet
    permissionMode: acceptEdits
    gate: human
    prompt: Write the documentation change described in the task.
  - id: sync
    title: Sync with main
    model: sonnet
    prompt: Merge the base branch in and commit.
finalize:
  commit: true
  pr: auto
reflection: false
`;

const reply =
  (yaml: string, sessionId = 'sess-d') =>
  () => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({
      ok: true,
      sessionId,
      costUsd: 0.2,
      resultText: `Here you go.\nFRIDAY_WORKFLOW_DRAFT ${JSON.stringify({ yaml })}`,
    }),
  });

let projectId = 0;
beforeEach(() => {
  runClaude.mockReset();
  for (const t of ['workflow_drafts', 'workflows', 'repos', 'projects']) dbRun(`DELETE FROM ${t}`);
  projectId = insert('projects', { name: `p-${Math.random().toString(36).slice(2)}`, dir: 'x', created_at: nowIso() });
  insert('repos', {
    project_id: projectId,
    name: 'web',
    path: '/tmp/web',
    default_branch: 'main',
    has_remote: 0,
    created_at: nowIso(),
  });
});

const untilSettled = (id: number) =>
  vi.waitFor(() => assert.notEqual(drafts.getDraftOrThrow(id).status, 'running'), { timeout: 10_000 });

test('a description becomes a validated, ready draft, and the designer was told the format, the examples and the project', async () => {
  runClaude.mockImplementationOnce(reply(YAML));
  const d = drafts.startDraft(projectId, 1, {
    description: 'a docs workflow that drafts the change, waits for my review, then syncs with main',
    hints: ['plan approval'],
  });
  assert.equal(d.status, 'running');
  await untilSettled(d.id);

  const row = drafts.publicDraft(drafts.getDraftOrThrow(d.id));
  const prompt = String(runClaude.mock.calls[0][0].prompt);
  assert.deepEqual(
    {
      status: row.status,
      name: row.definition!.name,
      stages: row.definition!.stages.map((s: any) => `${s.id}:${s.gate}`),
      yamlRoundTrips: /name: Docs change/.test(row.yaml!),
      cost: row.cost_usd,
      told: {
        format: /## The workflow format \(YAML\)/.test(prompt) && /onExhausted/.test(prompt),
        examples: /### feature.yaml/.test(prompt),
        project: /Repositories: web/.test(prompt),
        hint: /plan approval:/.test(prompt),
        readOnly: runClaude.mock.calls[0][0].permissionMode === 'default',
      },
    },
    {
      status: 'ready',
      name: 'Docs change',
      stages: ['draft:human', 'sync:auto'],
      yamlRoundTrips: true,
      cost: 0.2,
      told: { format: true, examples: true, project: true, hint: true, readOnly: true },
    },
  );
});

test('a draft the normalizer rejects gets one repair turn in the same session, with the exact error', async () => {
  runClaude
    .mockImplementationOnce(
      reply(YAML.replace('    prompt: Write the documentation change described in the task.\n', '')),
    )
    .mockImplementationOnce(reply(YAML));
  const d = drafts.startDraft(projectId, 1, { description: 'docs workflow' });
  await untilSettled(d.id);

  const repair = runClaude.mock.calls[1][0];
  assert.deepEqual(
    {
      status: drafts.getDraftOrThrow(d.id).status,
      resumed: repair.resume,
      told: /rejected: stage "draft": prompt is required/.test(String(repair.prompt)),
      cost: drafts.getDraftOrThrow(d.id).cost_usd,
    },
    { status: 'ready', resumed: 'sess-d', told: true, cost: 0.4 },
  );
});

test('a draft that still does not validate after the repair turn fails with the reason, and no workflow is saved', async () => {
  runClaude.mockImplementation(reply('name: Broken\nstages: []\n'));
  const d = drafts.startDraft(projectId, 1, { description: 'broken' });
  await untilSettled(d.id);
  const row = drafts.getDraftOrThrow(d.id);
  assert.equal(row.status, 'error');
  assert.match(String(row.error), /did not validate: workflow needs at least one stage/);
  assert.equal(runClaude.mock.calls.length, 2);
  assert.equal(one<any>('SELECT COUNT(*) c FROM workflows WHERE project_id = ?', projectId)!.c, 0);
});

test('a drafted name that the project already uses gets a suffix rather than a clash at Save', async () => {
  insert('workflows', {
    project_id: projectId,
    name: 'Docs change',
    description: '',
    definition: '{}',
    source: 'custom',
    created_at: nowIso(),
  });
  runClaude.mockImplementationOnce(reply(YAML));
  const d = drafts.startDraft(projectId, 1, { description: 'docs workflow' });
  await untilSettled(d.id);
  assert.equal(drafts.publicDraft(drafts.getDraftOrThrow(d.id)).definition!.name, 'Docs change 2');
});

test('regenerating hands the designer the previous draft and the notes, and an empty ask is refused up front', async () => {
  assert.throws(
    () => drafts.startDraft(projectId, 1, { description: '' }),
    (e: any) => e instanceof HttpError && /describe the workflow/.test(e.message),
  );
  assert.throws(
    () => drafts.startDraft(projectId, 1, { previous_yaml: YAML, notes: '' }),
    (e: any) => e instanceof HttpError && /what should change/.test(e.message),
  );

  runClaude.mockImplementationOnce(reply(YAML));
  const d = drafts.startDraft(projectId, 1, {
    description: 'docs workflow',
    previous_yaml: YAML,
    notes: 'drop the human gate',
  });
  await untilSettled(d.id);
  const prompt = String(runClaude.mock.calls[0][0].prompt);
  assert.match(prompt, /## The draft to revise/);
  assert.match(prompt, /drop the human gate/);
});

test('dismissing a running draft stops the designer and forgets the row', async () => {
  const cancel = vi.fn();
  runClaude.mockImplementationOnce(() => ({ pid: 1, outFile: 'x', cancel, promise: new Promise(() => {}) }));
  const d = drafts.startDraft(projectId, 1, { description: 'slow one' });
  drafts.deleteDraft(d.id);
  assert.equal(cancel.mock.calls.length, 1);
  assert.throws(
    () => drafts.getDraftOrThrow(d.id),
    (e: any) => e instanceof HttpError && e.status === 404,
  );
});

test('writing one stage from a note gives the designer the workflow, the stage settings, the current text and the note, and answers in place', async () => {
  runClaude.mockImplementationOnce(() => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({
      ok: true,
      sessionId: 's',
      costUsd: 0.05,
      resultText: `Done.\nFRIDAY_STAGE_PROMPT ${JSON.stringify({ prompt: 'Run npm test and fix what the change broke.' })}`,
    }),
  }));
  const stage = {
    id: 'test',
    title: 'Test',
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: ['Read', 'Edit', 'Bash'],
    gate: 'auto',
    prompt: 'Run the tests.',
    check: { command: 'npm test', rounds: 2, onExhausted: 'fail' },
  };
  const r = await drafts.writeStagePrompt(projectId, {
    note: 'fix what broke, note anything flaky',
    stage,
    workflow: { name: 'Feature', stages: [stage] },
  });
  const prompt = String(runClaude.mock.calls[0][0].prompt);
  assert.deepEqual(
    {
      answer: r,
      readOnly: runClaude.mock.calls[0][0].permissionMode === 'default',
      told: {
        workflow: /name: Feature/.test(prompt),
        settings:
          /Permissions: acceptEdits with tools Read, Edit, Bash/.test(prompt) &&
          /Check before the stage counts as done: .*npm test/.test(prompt),
        current: /## Its current instructions, to revise\nRun the tests\./.test(prompt),
        note: /fix what broke, note anything flaky/.test(prompt),
      },
    },
    {
      answer: { prompt: 'Run npm test and fix what the change broke.', cost_usd: 0.05 },
      readOnly: true,
      told: { workflow: true, settings: true, current: true, note: true },
    },
  );
});

test('writing a stage needs a note, and reports a designer that comes back empty-handed', async () => {
  await assert.rejects(
    drafts.writeStagePrompt(projectId, { note: '  ', stage: {}, workflow: {} }),
    (e: any) => e instanceof HttpError && /say what the stage should do/.test(e.message),
  );
  runClaude.mockImplementationOnce(() => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({ ok: true, sessionId: 's', costUsd: 0, resultText: 'I could not decide.' }),
  }));
  await assert.rejects(
    drafts.writeStagePrompt(projectId, { note: 'do it', stage: {}, workflow: {} }),
    (e: any) => e instanceof HttpError && /did not come back with instructions/.test(e.message),
  );
});

// A description that names a document with @doc:<slug> hands it to the designer,
// so a workflow can be drafted from a written process rather than its name.
test('a description that names a document hands it to the designer as a file', async () => {
  docs.createNote(projectId, {
    title: 'Release process',
    description: 'How releases go out',
    content: '# Releases',
    userId: null,
  });
  runClaude.mockImplementationOnce(reply(YAML));
  const d = drafts.startDraft(projectId, 1, {
    description: 'a release workflow that follows @doc:release-process',
    hints: [],
  });
  await untilSettled(d.id);

  const prompt = String(runClaude.mock.calls[0][0].prompt);
  assert.match(prompt, /## Referenced documents/);
  assert.match(
    prompt,
    /- @doc:release-process: .*release-process\.md - Release process - How releases go out \(text\/markdown\)/,
  );
});

test('a stage note that names a document hands it to the writer as a file', async () => {
  docs.createNote(projectId, { title: 'Review checklist', content: '- tests', userId: null });
  runClaude.mockImplementationOnce(() => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({
      ok: true,
      sessionId: 's',
      costUsd: 0.01,
      resultText: `FRIDAY_STAGE_PROMPT ${JSON.stringify({ prompt: 'Review against the checklist.' })}`,
    }),
  }));
  const res = await drafts.writeStagePrompt(projectId, {
    note: 'review the diff against @doc:review-checklist',
    stage: {},
    workflow: {},
  });
  assert.equal(res.prompt, 'Review against the checklist.');
  const prompt = String(runClaude.mock.calls[0][0].prompt);
  assert.match(prompt, /## Referenced documents/);
  assert.match(prompt, /review-checklist\.md/);
});
