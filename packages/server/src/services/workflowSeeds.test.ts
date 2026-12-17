import { test, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { insert, one, many, run as dbRun, getSetting } from '../db.js';
import { nowIso } from '../util.js';
import { migrateBuiltinWorkflows, seedBuiltinWorkflows, defaultWorkflowFor, applyAgentGates } from './workflowSeeds.js';
import { makeRepo } from '../test/fixtures.js';

// The one-time rewrite of builtin workflows onto the current seeds, and what it
// does with a builtin the seeds no longer carry: a rename in place, a retirement
// into a successor, or nothing at all.

const makeProject = () =>
  insert('projects', { name: `proj-${Math.random().toString(36).slice(2)}`, dir: 'x', created_at: nowIso() });

const oldFeature = {
  name: 'Feature',
  description: 'old',
  finalize: { commit: true, pr: 'auto' },
  reflection: false,
  stages: [
    {
      id: 'implement',
      title: 'Implement',
      model: 'sonnet',
      permissionMode: 'acceptEdits',
      allowedTools: ['Read'],
      gate: 'auto',
      retry: 0,
      maxTurns: 60,
      timeoutMin: 25,
      prompt: 'implement it',
    },
  ],
};
const oldParallel = {
  ...oldFeature,
  name: 'Feature (Parallel)',
  stages: [
    {
      ...oldFeature.stages[0],
      id: 'build',
      title: 'Build',
      kind: 'parallel',
      roles: [{ role: 'implementer' }, { role: 'verifier' }],
    },
  ],
};
const oldBuiltin = (name: string, stageIds: string[]) => ({
  name,
  description: 'old',
  finalize: { commit: true, pr: 'auto' },
  reflection: false,
  stages: stageIds.map(id => ({ ...oldFeature.stages[0], id, title: id, prompt: `${id} it` })),
});
const oldBugfix = oldBuiltin('Bugfix', ['reproduce', 'fix', 'sync']);
const oldQuickfix = oldBuiltin('Quickfix', ['implement', 'sync']);
const oldCrossRepo = oldBuiltin('Cross-repo change', ['scope', 'implement']);
const oldRefactor = oldBuiltin('Refactor', ['baseline', 'refactor']);
const oldDependencyUpgrade = oldBuiltin('Dependency upgrade', ['survey', 'upgrade']);

const builtin = (projectId: number, def: { name: string; description: string; [key: string]: unknown }) =>
  insert('workflows', {
    project_id: projectId,
    name: def.name,
    description: def.description,
    definition: JSON.stringify(def),
    source: 'builtin',
    origin_id: null,
    created_by: null,
    created_at: nowIso(),
    updated_at: null,
  });

const makeTaskOn = (projectId: number, workflowId: number) =>
  insert('tasks', {
    project_id: projectId,
    title: 'Add the dropdown',
    description: '',
    status: 'ready',
    priority: 'P2',
    position: 1,
    workflow_id: workflowId,
    created_at: nowIso(),
  });

const definitionOf = (id: number) =>
  JSON.parse(one<any>('SELECT definition FROM workflows WHERE id = ?', id)!.definition);
const stageIdsOf = (id: number) => definitionOf(id).stages.map((s: any) => s.id);
const nameOf = (id: number) => one<any>('SELECT name FROM workflows WHERE id = ?', id)?.name ?? null;
const workflowOfTask = (id: number) => one<any>('SELECT workflow_id FROM tasks WHERE id = ?', id)!.workflow_id;
const namesIn = (projectId: number) =>
  many<any>('SELECT name FROM workflows WHERE project_id = ?', projectId)
    .map(w => w.name)
    .sort();

beforeEach(() => {
  for (const t of ['tasks', 'workflows', 'repos', 'projects']) dbRun(`DELETE FROM ${t}`);
  dbRun(`DELETE FROM settings WHERE key LIKE 'builtin_workflows_migrated_%'`);
});

test('a retired builtin is removed and its tasks move to the successor, while the rest are rewritten onto the seeds', () => {
  const projectId = makeProject();
  const featureId = builtin(projectId, oldFeature);
  const parallelId = builtin(projectId, oldParallel);
  const taskId = makeTaskOn(projectId, parallelId);

  migrateBuiltinWorkflows();

  const feature = definitionOf(featureId);
  assert.deepEqual(
    {
      names: namesIn(projectId),
      taskWorkflow: workflowOfTask(taskId),
      featureJudged: feature.stages.find((s: any) => s.id === 'implement')?.check?.judge !== undefined,
      featureHasNoParallel: JSON.stringify(feature).includes('"kind":"parallel"'),
    },
    { names: ['Feature'], taskWorkflow: featureId, featureJudged: true, featureHasNoParallel: false },
  );
});

// The successor row is missing, so this is a rename rather than a retirement:
// the row keeps its id, and with it every task, so nothing is cut loose.
test('a retired builtin with no successor row in its project is renamed in place, tasks and all', () => {
  const projectId = makeProject();
  const parallelId = builtin(projectId, oldParallel);
  const taskId = makeTaskOn(projectId, parallelId);

  migrateBuiltinWorkflows();

  assert.deepEqual(namesIn(projectId), ['Feature']);
  assert.equal(workflowOfTask(taskId), parallelId);
});

test('the migration runs once: a second boot leaves a hand-edited builtin alone', () => {
  const projectId = makeProject();
  const featureId = builtin(projectId, oldFeature);
  migrateBuiltinWorkflows();
  dbRun('UPDATE workflows SET definition = ? WHERE id = ?', JSON.stringify(oldFeature), featureId);

  migrateBuiltinWorkflows();

  assert.equal(
    one<any>('SELECT definition FROM workflows WHERE id = ?', featureId)!.definition,
    JSON.stringify(oldFeature),
  );
});

// ---------- v10 (docs/workflow-simplification-plan.md, Phase 2) ----------

test('v13 sets the migration flag under its own key, distinct from every version before it', () => {
  const projectId = makeProject();
  builtin(projectId, oldFeature);

  migrateBuiltinWorkflows();

  assert.ok(getSetting('builtin_workflows_migrated_v13'), 'v13 should record that it ran');
  assert.ok(!getSetting('builtin_workflows_migrated_v12'), 'v12 is a different key and stays unset');
});

// ---------- agent gates (docs/autopilot-plan.md, question 8) ----------

const gatesOf = (id: number) => Object.fromEntries(definitionOf(id).stages.map((s: any) => [s.id, s.gate ?? 'auto']));

// A builtin exactly as the previous seed wrote it: today's seed with the agent
// gates put back to the default the stages had before.
const previousSeed = (name: string) => {
  const projectId = makeProject();
  seedBuiltinWorkflows(projectId, null);
  const row = one<any>('SELECT id, definition FROM workflows WHERE project_id = ? AND name = ?', projectId, name)!;
  const def = JSON.parse(row.definition);
  for (const stage of def.stages) if (stage.gate === 'agent') stage.gate = 'auto';
  dbRun('DELETE FROM workflows WHERE project_id = ?', projectId);
  return { def, projectId };
};

test('the agent-gate step gives an untouched builtin its agent gates, and does not run the wholesale migration', () => {
  const { def, projectId } = previousSeed('Feature');
  const featureId = builtin(projectId, def);
  const fix = previousSeed('Fix');
  const fixId = builtin(projectId, fix.def);
  dbRun(`INSERT INTO settings (key, value) VALUES ('builtin_workflows_migrated_v13', 'earlier')`);

  applyAgentGates();

  assert.deepEqual(gatesOf(featureId), { plan: 'human', implement: 'auto', verify: 'agent' });
  assert.deepEqual(gatesOf(fixId), { reproduce: 'agent', fix: 'auto' });
  assert.equal(
    JSON.stringify(definitionOf(featureId).stages.map((s: any) => s.prompt)),
    JSON.stringify(def.stages.map((s: any) => s.prompt)),
    'nothing but the gates changed',
  );
  assert.ok(getSetting('builtin_workflow_agent_gates_v1'), 'it records that it ran, under its own key');
  assert.ok(!getSetting('builtin_workflows_migrated_v14'), 'the wholesale migration key is not bumped');
});

test('a hand-edited builtin is left exactly as it is, and so is a custom workflow', () => {
  const { def, projectId } = previousSeed('Feature');
  const edited = JSON.parse(JSON.stringify(def));
  edited.stages[1].prompt = 'my own implement prompt';
  const editedId = builtin(projectId, edited);
  const otherProject = makeProject();
  const customId = insert('workflows', {
    project_id: otherProject,
    name: 'Feature',
    description: 'custom',
    definition: JSON.stringify(def),
    source: 'custom',
    origin_id: null,
    created_by: null,
    created_at: nowIso(),
    updated_at: null,
  });

  applyAgentGates();

  assert.equal(one<any>('SELECT definition FROM workflows WHERE id = ?', editedId)!.definition, JSON.stringify(edited));
  assert.deepEqual(gatesOf(editedId), { plan: 'human', implement: 'auto', verify: 'auto' });
  assert.equal(one<any>('SELECT definition FROM workflows WHERE id = ?', customId)!.definition, JSON.stringify(def));
});

test('the agent-gate step runs once: a later boot leaves a row put back by hand alone', () => {
  const { def, projectId } = previousSeed('Feature');
  const featureId = builtin(projectId, def);
  applyAgentGates();
  dbRun('UPDATE workflows SET definition = ? WHERE id = ?', JSON.stringify(def), featureId);

  applyAgentGates();

  assert.equal(one<any>('SELECT definition FROM workflows WHERE id = ?', featureId)!.definition, JSON.stringify(def));
});

test('a database that never ran v13 gets the gates from the wholesale rewrite, and the step then changes nothing', () => {
  const projectId = makeProject();
  const featureId = builtin(projectId, oldFeature);

  migrateBuiltinWorkflows();
  applyAgentGates();

  assert.deepEqual(gatesOf(featureId), { plan: 'human', implement: 'auto', verify: 'agent' });
});

test('the seed files carry the agent gates question 8 names, and no more', () => {
  const projectId = makeProject();
  seedBuiltinWorkflows(projectId, null);
  const byName = Object.fromEntries(
    many<any>('SELECT name, id FROM workflows WHERE project_id = ?', projectId).map(w => [w.name, gatesOf(w.id)]),
  );
  assert.deepEqual(byName, {
    Feature: { plan: 'human', implement: 'auto', verify: 'agent' },
    Fix: { reproduce: 'agent', fix: 'auto' },
    Quick: { implement: 'auto' },
    Investigate: { investigate: 'agent', report: 'human' },
    // The Video workflow's storyboard and cut are human gates, never agent-confirmed.
    Video: { plan: 'human', produce: 'human' },
  });
});

test('v10 renames Bugfix to Fix and Quickfix to Quick, keeping the row and its tasks', () => {
  const projectId = makeProject();
  const bugfixId = builtin(projectId, oldBugfix);
  const quickfixId = builtin(projectId, oldQuickfix);
  const bugTask = makeTaskOn(projectId, bugfixId);
  const quickTask = makeTaskOn(projectId, quickfixId);

  migrateBuiltinWorkflows();

  assert.deepEqual(
    {
      bugfix: nameOf(bugfixId),
      quickfix: nameOf(quickfixId),
      bugTask: workflowOfTask(bugTask),
      quickTask: workflowOfTask(quickTask),
      fixStages: stageIdsOf(bugfixId),
      quickStages: stageIdsOf(quickfixId),
    },
    {
      bugfix: 'Fix',
      quickfix: 'Quick',
      bugTask: bugfixId,
      quickTask: quickfixId,
      fixStages: ['reproduce', 'fix'],
      quickStages: ['implement'],
    },
  );
});

test('v10 retires Cross-repo change and Refactor into Feature and moves their tasks onto it', () => {
  const projectId = makeProject();
  const featureId = builtin(projectId, oldFeature);
  const crossRepoId = builtin(projectId, oldCrossRepo);
  const refactorId = builtin(projectId, oldRefactor);
  const crossRepoTask = makeTaskOn(projectId, crossRepoId);
  const refactorTask = makeTaskOn(projectId, refactorId);

  migrateBuiltinWorkflows();

  assert.deepEqual(namesIn(projectId), ['Feature']);
  assert.deepEqual([workflowOfTask(crossRepoTask), workflowOfTask(refactorTask)], [featureId, featureId]);
});

test('v10 switches a multi-repository project whose default was Cross-repo change onto Feature', () => {
  const projectId = makeProject();
  const featureId = builtin(projectId, oldFeature);
  const crossRepoId = builtin(projectId, oldCrossRepo);
  dbRun('UPDATE projects SET default_workflow_id = ? WHERE id = ?', crossRepoId, projectId);
  makeRepo(projectId, { name: 'backend' });
  makeRepo(projectId, { name: 'web' });

  migrateBuiltinWorkflows();

  assert.equal(
    one<any>('SELECT default_workflow_id FROM projects WHERE id = ?', projectId)!.default_workflow_id,
    featureId,
  );
  assert.equal(defaultWorkflowFor(projectId), featureId, 'a new task defaults to Feature whatever the repo count');
});

// Dependency upgrade and Release prep left the seed directory for the
// marketplace without a successor. v11 drops such a row once nothing in the
// project uses it, and keeps it, untouched, while a task or the project default
// still does - a task is never left without a workflow.
test('v11 drops a Dependency upgrade row that no task and no default uses', () => {
  const projectId = makeProject();
  const featureId = builtin(projectId, oldFeature);
  builtin(projectId, oldDependencyUpgrade);

  migrateBuiltinWorkflows();

  assert.deepEqual(namesIn(projectId), ['Feature']);
  assert.notDeepEqual(definitionOf(featureId), oldFeature, 'the seeded builtins are still rewritten around it');
});

test('v11 keeps a Dependency upgrade row that a task still runs on, exactly as it stands', () => {
  const projectId = makeProject();
  builtin(projectId, oldFeature);
  const upgradeId = builtin(projectId, oldDependencyUpgrade);
  const task = makeTaskOn(projectId, upgradeId);

  migrateBuiltinWorkflows();

  assert.deepEqual(namesIn(projectId), ['Dependency upgrade', 'Feature']);
  assert.deepEqual(definitionOf(upgradeId), oldDependencyUpgrade);
  assert.equal(workflowOfTask(task), upgradeId);
});

test('v11 keeps a Dependency upgrade row that is still the project default', () => {
  const projectId = makeProject();
  builtin(projectId, oldFeature);
  const upgradeId = builtin(projectId, oldDependencyUpgrade);
  dbRun('UPDATE projects SET default_workflow_id = ? WHERE id = ?', upgradeId, projectId);

  migrateBuiltinWorkflows();

  assert.deepEqual(namesIn(projectId), ['Dependency upgrade', 'Feature']);
});

test('v10 strips the sync stage from a builtin it rewrites: finalize.sync merges the base branch instead', () => {
  const projectId = makeProject();
  const featureId = builtin(projectId, {
    ...oldFeature,
    stages: [...oldFeature.stages, { ...oldFeature.stages[0], id: 'sync', title: 'Sync with main', prompt: 'sync it' }],
  });

  migrateBuiltinWorkflows();

  assert.deepEqual(stageIdsOf(featureId), ['plan', 'implement', 'verify']);
  assert.equal(definitionOf(featureId).finalize.sync, true);
});

test('v10 rewrites a builtin onto rungs, with no model of its own on a stage or a judge', () => {
  const projectId = makeProject();
  const featureId = builtin(projectId, oldFeature);

  migrateBuiltinWorkflows();

  const feature = definitionOf(featureId);
  const implement = feature.stages.find((s: any) => s.id === 'implement');
  assert.deepEqual(
    feature.stages.map((s: any) => s.rung),
    ['think', 'build', 'build'],
  );
  assert.deepEqual(
    { rounds: implement.check.rounds, onExhausted: implement.check.onExhausted, command: implement.check.command },
    { rounds: 5, onExhausted: 'continue', command: 'npm run typecheck && npm test' },
  );
  assert.equal(implement.check.judge.model, implement.model, 'the judge follows the stage, so it follows the rung');
});

test('seedBuiltinWorkflows seeds exactly the five builtins into a new project', () => {
  const projectId = makeProject();

  seedBuiltinWorkflows(projectId, null);

  assert.deepEqual(namesIn(projectId), ['Feature', 'Fix', 'Investigate', 'Quick', 'Video']);
});

// Video shipped after every existing project already had the other four. Boot
// seeds every project (index.ts), and seeding is by name, so the one missing
// builtin is added and nothing a project already has is touched - which is why
// adding a seed needs no bump of the destructive migration key above.
test('an existing project gains the Video builtin at the next seeding, and keeps its own copies as they are', () => {
  const projectId = makeProject();
  const featureId = builtin(projectId, oldFeature);
  for (const name of ['Fix', 'Investigate', 'Quick']) builtin(projectId, { ...oldFeature, name });

  seedBuiltinWorkflows(projectId, null);

  const video = one<any>(`SELECT * FROM workflows WHERE project_id = ? AND name = 'Video'`, projectId)!;
  assert.deepEqual(
    {
      names: namesIn(projectId),
      source: video.source,
      target: JSON.parse(video.definition).target,
      featureUntouched: definitionOf(featureId).description === 'old',
    },
    {
      names: ['Feature', 'Fix', 'Investigate', 'Quick', 'Video'],
      source: 'builtin',
      target: 'video',
      featureUntouched: true,
    },
  );
});
