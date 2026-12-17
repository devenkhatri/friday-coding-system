import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { one, many, run as dbRun } from '../db.js';
import type { ClaudeResult } from './claude.js';
import * as reflection from './reflection.js';
import * as learning from './learning.js';
import * as memory from './memory.js';
import { readRunEvents } from './runner/events.js';
import { makeProject, makeTask, makeRun, mockClaude } from '../test/fixtures.js';

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

vi.mock('./gitops.js', () => ({
  diffVsBase: async () => ({ diff: '', stat: ' 1 file changed, 2 insertions(+)\n', ahead: 1 }),
}));

function reply(result: Partial<ClaudeResult>) {
  runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: true, ...result }), cancel: vi.fn() });
}

function newProject(dir?: string): { id: number; dir: string; root: string | null } {
  return makeProject({ name: 'proj', dir });
}

// A run whose workflow has reflection turned on, two stages ("plan", "implement"),
// and a task Q/A - everything runReflection reads to build its prompt.
function newRun(
  projectId: number,
  title = 'Add login form',
  reflection: { model: string; focus?: string[] } = { model: 'haiku' },
): { runId: number; taskId: number } {
  const task = makeTask(projectId, {
    title,
    description: 'Build a login form with validation.',
    status: 'running',
  });
  const run = makeRun(task.id, projectId, 1, {
    workflowName: 'Feature',
    workflowDef: {
      reflection,
      stages: [{ id: 'plan' }, { id: 'implement' }],
    },
    status: 'running',
    stages: [
      { id: 'plan', title: 'Plan', status: 'done', summary: 'planned the form fields', attempts: 0 },
      { id: 'implement', title: 'Implement', status: 'done', summary: 'built the form', attempts: 0 },
    ],
    worktree: 'C:/nope',
  });
  return { runId: run.id, taskId: task.id };
}

beforeEach(() => {
  runClaude.mockReset();
  for (const t of ['incidents', 'lessons', 'runs', 'tasks', 'comments', 'task_activity', 'repos', 'projects'])
    dbRun(`DELETE FROM ${t}`);
});

test('a reflection reply with two lessons inserts two rows tied to the run, clamped and scoped', async () => {
  const p = newProject();
  const { runId } = newRun(p.id);
  reply({
    resultText: `Some analysis...\nFRIDAY_REFLECTION ${JSON.stringify({
      lessons: [
        {
          tier: 'project',
          situation: 'running the plan stage on this repo',
          rule: 'always check the workflow yaml before editing runner/prompts.ts',
          keywords: ['workflow', 'yaml', 'prompts'],
          stage_ids: ['plan', 'implement', 'no-such-stage'],
          confidence: 0.95,
        },
        {
          tier: 'system',
          situation: 'running npm test on this machine',
          rule: 'close file watchers first or the run hangs',
          keywords: ['npm', 'test', 'watcher'],
          stage_ids: [],
          confidence: 0.05,
        },
      ],
    })}`,
    costUsd: 0.02,
  });

  await reflection.runReflection(runId);

  const rows = many<{ id: number }>('SELECT id FROM lessons ORDER BY id');
  assert.equal(rows.length, 2);

  const l1 = learning.getLesson(rows[0].id)!;
  assert.equal(l1.provenance, 'reflection');
  assert.deepEqual(l1.evidence, [runId]);
  assert.deepEqual(l1.scope.stage_ids, ['plan', 'implement'], 'a stage id absent from the workflow is dropped');
  assert.equal(l1.scope.workflow, 'Feature');
  assert.deepEqual(l1.scope.keywords, ['workflow', 'yaml', 'prompts']);
  assert.equal(l1.confidence, 0.7, 'confidence above 0.7 is clamped down');

  const l2 = learning.getLesson(rows[1].id)!;
  assert.equal(l2.tier, 'system');
  assert.equal(l2.confidence, 0.3, 'confidence below 0.3 is clamped up');

  assert.equal(one<{ cost_usd: number }>('SELECT cost_usd FROM runs WHERE id = ?', runId)!.cost_usd, 0.02);
});

test('a reworded duplicate of an active lesson strengthens it instead of inserting', async () => {
  const p = newProject();
  const existing = learning.upsertLesson(p.id, {
    tier: 'project',
    situation: 'running the plan stage on this repo',
    rule: 'always check the workflow yaml before editing runner/prompts.ts',
    scope: { workflow: 'Feature', keywords: ['workflow'] },
    confidence: 0.6,
  });
  const { runId } = newRun(p.id);
  reply({
    resultText: `FRIDAY_REFLECTION ${JSON.stringify({
      lessons: [
        {
          tier: 'project',
          situation: 'when running the plan stage in this repository',
          rule: 'check the workflow yaml file before editing runner/prompts.ts',
          keywords: ['workflow'],
          stage_ids: [],
          confidence: 0.6,
        },
      ],
    })}`,
  });

  await reflection.runReflection(runId);

  assert.equal(many('SELECT id FROM lessons').length, 1, 'no new row is inserted for a near-duplicate');
  const after = learning.getLesson(existing.id)!;
  assert.equal(after.times_seen, 2);
  assert.ok(after.evidence.includes(runId));
});

test('an empty lessons list writes nothing and leaves lessons.md untouched', async () => {
  const p = newProject(`refl-empty-${crypto.randomUUID()}`);
  memory.ensureProjectMemory(p);
  const before = memory.readTier('project', p);
  const { runId } = newRun(p.id);
  reply({ resultText: 'FRIDAY_REFLECTION {"lessons":[]}' });

  await reflection.runReflection(runId);

  assert.equal(many('SELECT id FROM lessons').length, 0);
  assert.equal(memory.readTier('project', p), before);
});

test('one malformed lesson (missing a rule) does not lose the valid one beside it', async () => {
  const p = newProject();
  const { runId } = newRun(p.id);
  reply({
    resultText: `FRIDAY_REFLECTION ${JSON.stringify({
      lessons: [
        { tier: 'project', situation: 'missing its rule entirely', keywords: [], stage_ids: [], confidence: 0.5 },
        {
          tier: 'global',
          situation: 'writing a new server test file',
          rule: 'reach for the builders in test/fixtures.ts instead of hand-rolled inserts',
          keywords: ['fixtures', 'test'],
          stage_ids: [],
          confidence: 0.5,
        },
      ],
    })}`,
  });

  await reflection.runReflection(runId);

  const rows = many<{ rule: string }>('SELECT rule FROM lessons');
  assert.equal(rows.length, 1);
  assert.match(rows[0].rule, /fixtures/);
});

test('a reflection reply that names a category stores it, and one without a category is classified', async () => {
  const p = newProject();
  const { runId } = newRun(p.id);
  reply({
    resultText: `FRIDAY_REFLECTION ${JSON.stringify({
      lessons: [
        {
          tier: 'project',
          situation: 'regenerating the lockfile after a merge conflict',
          rule: 'delete package-lock.json and run npm install again',
          keywords: ['lockfile', 'merge'],
          stage_ids: [],
          confidence: 0.5,
          category: 'git',
        },
        {
          tier: 'project',
          situation: 'writing a web test',
          rule: 'click through userEvent so assertions see the flushed state',
          keywords: ['test', 'assertions'],
          stage_ids: [],
          confidence: 0.5,
        },
      ],
    })}`,
  });

  await reflection.runReflection(runId);

  const rows = many<{ situation: string; category: string }>('SELECT situation, category FROM lessons ORDER BY id');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].category, 'git', 'the category the reply named is stored');
  assert.equal(rows[1].category, 'testing', 'a reply with no category is classified');
});

test('the memory run event carries a When situation: rule line', async () => {
  const p = newProject();
  const { runId } = newRun(p.id);
  reply({
    resultText: `FRIDAY_REFLECTION ${JSON.stringify({
      lessons: [
        {
          tier: 'project',
          situation: 'editing a workflow prompt',
          rule: 'update the seed workflow yaml to match',
          keywords: ['workflow', 'seed'],
          stage_ids: [],
          confidence: 0.5,
        },
      ],
    })}`,
  });

  await reflection.runReflection(runId);

  const memoryEvent = readRunEvents(runId).find(e => e.type === 'memory');
  assert.ok(memoryEvent, 'a memory event is emitted');
  const lessons = memoryEvent.lessons as { tier: string; lesson: string }[];
  assert.equal(lessons.length, 1);
  assert.equal(lessons[0].tier, 'project');
  assert.equal(lessons[0].lesson, 'When editing a workflow prompt: update the seed workflow yaml to match');
});

// docs/memory-categories-plan.md, Phase 2: a workflow's reflection.focus steers
// what the reflection agent looks for.
test("a workflow with reflection.focus adds a 'prefer these categories' rule to the prompt", async () => {
  const p = newProject();
  const { runId } = newRun(p.id, 'Add login form', { model: 'haiku', focus: ['git'] });
  reply({ resultText: 'FRIDAY_REFLECTION {"lessons":[]}' });

  await reflection.runReflection(runId);

  const prompt = String(runClaude.mock.calls[0][0].prompt);
  assert.match(prompt, /Prefer lessons in these categories: git\. Anything outside them must be striking/);
});

test('a workflow without reflection.focus adds no such rule', async () => {
  const p = newProject();
  const { runId } = newRun(p.id);
  reply({ resultText: 'FRIDAY_REFLECTION {"lessons":[]}' });

  await reflection.runReflection(runId);

  const prompt = String(runClaude.mock.calls[0][0].prompt);
  assert.doesNotMatch(prompt, /Prefer lessons in these categories/);
});
