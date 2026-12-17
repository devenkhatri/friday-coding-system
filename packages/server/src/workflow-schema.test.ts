import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  JUDGE_DEFAULTS,
  normalizeWorkflow,
  resolveWorkflowScopes,
  workflowFromYaml,
  workflowToYaml,
} from './workflow-schema.js';
import { STAGE_PRESETS } from './services/stagePresets.js';

// The board's per-stage model badge reads StageDef.model straight from the
// normalized workflow, so the default/pass-through behavior here is load-bearing.

test('normalizeWorkflow defaults a stage with no model to sonnet', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'plan', prompt: 'plan the work' }],
  });
  assert.equal(wf.stages[0].model, 'sonnet');
});

test('normalizeWorkflow preserves an explicit model per stage', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [
      { id: 'plan', prompt: 'plan the work', model: 'opus' },
      { id: 'implement', prompt: 'implement the plan', model: 'haiku' },
    ],
  });
  assert.equal(wf.stages[0].model, 'opus');
  assert.equal(wf.stages[1].model, 'haiku');
});

// Feature drives the product right after implementing: the stage needs the
// product running, and the worker's own "friday-e2e run --changed" IS the
// verification, scoped to what this task changed - there is no check behind it
// any more (docs/workflow-speed-plan.md, "each objective check runs once per
// stage"), since a second, identical run used to collide with the worker's
// still-open browser. Test and Self-review are gone (Phase 2): Implement's own
// command check covers the suite, and the judge is the one review this diff
// gets. The sync stage is gone too (docs/workflow-simplification-plan.md,
// Phase 1a): finalize.sync merges the base branch in code and only starts an
// agent when that merge conflicts.
test('the builtin Feature workflow is plan, implement, verify - and verify has no check of its own', () => {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../seed-workflows');
  const wf = workflowFromYaml(fs.readFileSync(path.join(dir, 'feature.yaml'), 'utf8'));
  const ids = wf.stages.map(s => s.id);
  const implement = wf.stages.find(s => s.id === 'implement')!;
  const verify = wf.stages.find(s => s.id === 'verify')!;
  assert.deepEqual(
    {
      ids,
      implementCommand: implement.check?.command,
      implementRounds: implement.check?.rounds,
      // Stages name a rung of the project's model ladder, never a model
      // (docs/workflow-simplification-plan.md, Phase 3).
      rungs: wf.stages.map(s => s.rung),
      sync: wf.finalize.sync,
      app: verify.app,
      verifyHasCheck: verify.check !== undefined,
      // Not "Verify in browser": the stage covers a web, mobile or desktop
      // product, and a change proved another way altogether (task #123).
      verifyTitle: verify.title,
      timeoutMin: verify.timeoutMin,
      // The flow tutorial (friday-e2e, FRIDAY_APP_URL, ...) is no longer in the
      // YAML at all: the runner adds it for any app: true stage, see
      // appVerifyBlock in runner/prompts.ts (docs/workflow-simplification-plan.md,
      // Phase 1b). The stage's own prompt says only what to verify.
      verifyPrompt: verify.prompt,
    },
    {
      ids: ['plan', 'implement', 'verify'],
      implementCommand: 'npm run typecheck && npm test',
      implementRounds: 5,
      rungs: ['think', 'build', 'build'],
      sync: true,
      app: true,
      verifyHasCheck: false,
      verifyTitle: 'Verify',
      timeoutMin: 30,
      verifyPrompt:
        "Verify this task's user-visible behaviour and attach what you captured as evidence. Record a flow " +
        'against the product Friday started for you when the change shows there; when it does not, prove the ' +
        'behaviour whatever way fits this change and say why you chose it.',
    },
  );
});

test('a stage that needs the product running says so with app: true, and nothing else carries the key', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [
      { id: 'verify', prompt: 'drive it', app: true },
      { id: 'sync', prompt: 'sync', app: false },
      { id: 'plan', prompt: 'plan' },
    ],
  });
  assert.deepEqual(
    wf.stages.map(s => s.app),
    [true, undefined, undefined],
  );
  assert.deepEqual(workflowFromYaml(workflowToYaml(wf)), wf);
  assert.equal(workflowToYaml(wf).match(/app: true/g)?.length, 1);
});

// A stage's scope (docs/product-tasks-plan.md, Phase 2a): absent or repo is
// how every stage runs today, and 'project' is the one other value the runner
// understands. Nothing else in this file's schema changes behavior yet - the
// runner side (workspace, guard, fan-out) is built separately.

test('a project-scope stage parses to scope: project, and repo or junk parses to no scope key at all', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [
      { id: 'audit', prompt: 'audit the repos', scope: 'project' },
      { id: 'implement', prompt: 'implement', scope: 'repo' },
      { id: 'test', prompt: 'test', scope: 'nonsense' },
      { id: 'plan', prompt: 'plan' },
    ],
  });
  assert.deepEqual(
    wf.stages.map(s => s.scope),
    ['project', undefined, undefined, undefined],
  );
});

test('a stage scope round-trips through YAML, with no scope key for a repo-scope stage', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [
      { id: 'audit', prompt: 'audit the repos', scope: 'project' },
      { id: 'implement', prompt: 'implement' },
    ],
  });
  assert.deepEqual(workflowFromYaml(workflowToYaml(wf)), wf);
  assert.equal(workflowToYaml(wf).match(/scope: project/g)?.length, 1);
});

// 'auto' defers a stage's scope to the project's repository count at run start
// (docs/workflow-simplification-plan.md, Phase 2: Feature's plan stage takes
// scope: project only for a multi-repository project). The schema itself just
// has to accept the value and round-trip it - resolveWorkflowScopes below is
// what turns it into a plain 'project' or absent.
test('an auto-scope stage parses to scope: auto, same as project or junk parse to their own value', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [
      { id: 'plan', prompt: 'plan the work', scope: 'auto' },
      { id: 'audit', prompt: 'audit the repos', scope: 'project' },
      { id: 'implement', prompt: 'implement', scope: 'repo' },
      { id: 'test', prompt: 'test', scope: 'nonsense' },
    ],
  });
  assert.deepEqual(
    wf.stages.map(s => s.scope),
    ['auto', 'project', undefined, undefined],
  );
});

test('an auto-scope stage round-trips through YAML', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'plan', prompt: 'plan the work', scope: 'auto' }],
  });
  assert.deepEqual(workflowFromYaml(workflowToYaml(wf)), wf);
  assert.equal(workflowToYaml(wf).match(/scope: auto/g)?.length, 1);
});

test('resolveWorkflowScopes resolves auto to project when the project has more than one repository', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [
      { id: 'plan', prompt: 'plan the work', scope: 'auto' },
      { id: 'implement', prompt: 'implement' },
    ],
  });
  const resolved = resolveWorkflowScopes(wf, 2);
  assert.deepEqual(
    resolved.stages.map(s => s.scope),
    ['project', undefined],
  );
});

test('resolveWorkflowScopes drops auto to repo scope for a project with one repository or none', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'plan', prompt: 'plan the work', scope: 'auto' }],
  });
  assert.equal(resolveWorkflowScopes(wf, 1).stages[0].scope, undefined);
  assert.equal(resolveWorkflowScopes(wf, 0).stages[0].scope, undefined);
});

test('resolveWorkflowScopes leaves an explicit project scope unchanged, whatever the repo count', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'audit', prompt: 'audit the repos', scope: 'project' }],
  });
  assert.equal(resolveWorkflowScopes(wf, 1).stages[0].scope, 'project');
});

test('resolveWorkflowScopes returns the same object when no stage is auto-scope', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'implement', prompt: 'implement' }],
  });
  assert.equal(resolveWorkflowScopes(wf, 2), wf);
});

// ---------- legacy parallel stages ----------
//
// `kind: parallel` no longer exists, but saved workflows and marketplace YAML
// that still say it must load: the stage is converted to a checked stage rather
// than rejected.

const legacy = (stage: Record<string, unknown>) =>
  normalizeWorkflow({
    name: 'Feature (Parallel)',
    stages: [{ id: 'build', prompt: 'deliver the plan', kind: 'parallel', retry: 1, ...stage }],
  }).stages[0];

test('a legacy parallel stage becomes a plain stage judged by its verifier', () => {
  const s = legacy({
    model: 'sonnet',
    roles: [
      { role: 'implementer', model: 'sonnet', maxTurns: 100, timeoutMin: 30, prompt: 'implement the plan' },
      { role: 'verifier', model: 'haiku', maxTurns: 60, timeoutMin: 30, prompt: 'verify it' },
      { role: 'test-writer', prompt: 'write the tests' },
    ],
  });
  assert.equal('kind' in s, false);
  assert.equal('roles' in s, false);
  assert.deepEqual(
    {
      model: s.model,
      maxTurns: s.maxTurns,
      timeoutMin: s.timeoutMin,
      permissionMode: s.permissionMode,
      prompt: s.prompt,
      judge: {
        model: s.check!.judge!.model,
        prompt: s.check!.judge!.prompt,
        maxTurns: s.check!.judge!.maxTurns,
        tools: s.check!.judge!.allowedTools,
      },
      rounds: s.check!.rounds,
      onExhausted: s.check!.onExhausted,
      command: s.check!.command,
    },
    {
      model: 'sonnet',
      maxTurns: 100,
      timeoutMin: 30,
      permissionMode: 'acceptEdits',
      // the shared brief, then the implementer's own, then the test-writer's folded in
      prompt: 'deliver the plan\n\nimplement the plan\n\nwrite the tests',
      judge: { model: 'haiku', prompt: 'verify it', maxTurns: 60, tools: ['Read', 'Glob', 'Grep', 'Bash'] },
      rounds: 2,
      onExhausted: 'fail',
      command: undefined, // retry 1 was two attempts
    },
  );
});

test('a legacy parallel stage without a verifier converts to an unchecked stage', () => {
  const s = legacy({ roles: [{ role: 'implementer' }] });
  assert.equal('check' in s, false);
  assert.match(s.prompt, /deliver the plan/);
  assert.match(s.prompt, /You own the implementation/); // the old implementer default
});

test('a converted legacy stage serializes as a plain checked stage', () => {
  const wf = normalizeWorkflow({
    name: 'Feature (Parallel)',
    stages: [
      { id: 'plan', prompt: 'plan' },
      { id: 'build', prompt: 'build', kind: 'parallel', roles: [{ role: 'implementer' }, { role: 'verifier' }] },
      { id: 'review', prompt: 'review' },
    ],
  });
  const text = workflowToYaml(wf);
  assert.equal(text.includes('parallel'), false);
  assert.equal(text.includes('roles'), false);
  assert.deepEqual(workflowFromYaml(text), wf);
  assert.deepEqual(
    wf.stages.map(s => s.id),
    ['plan', 'build', 'review'],
  );
});

test('reordering stages round-trips through YAML in the new order', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [
      { id: 'plan', prompt: 'plan' },
      { id: 'implement', prompt: 'implement' },
      { id: 'test', prompt: 'test' },
    ],
  });
  const moved = { ...wf, stages: [wf.stages[2], wf.stages[0], wf.stages[1]] };
  assert.deepEqual(
    workflowFromYaml(workflowToYaml(moved)).stages.map(s => s.id),
    ['test', 'plan', 'implement'],
  );
});

// ---------- checks ----------
//
// `check` is opt-in like `kind`, and for the same reason: a workflow that never
// heard of checks must serialize exactly as it always did.

const checked = (check: unknown, stage: Record<string, unknown> = {}) =>
  normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'implement', prompt: 'implement the plan', ...stage, check }],
  }).stages[0];

test('a stage without a check has no check key at all', () => {
  const wf = normalizeWorkflow({ name: 'Feature', stages: [{ id: 'plan', prompt: 'plan the work' }] });
  assert.equal('check' in wf.stages[0], false);
  assert.equal(workflowToYaml(wf).includes('check'), false);
  assert.equal('check' in checked(false), false);
});

test('a command-only check serializes without a judge and with defaults filled', () => {
  const s = checked({ command: '  npm test  ' });
  assert.deepEqual(s.check, { rounds: 2, onExhausted: 'fail', command: 'npm test' });
  assert.equal(workflowToYaml({ ...normalizeWorkflow({ name: 'F', stages: [s] }) }).includes('judge'), false);
});

// check.baseline (docs/workflow-simplification-plan.md, Phase 3): only the
// literal true is ever accepted, the same way an unrecognized `onExhausted`
// falls back to its default rather than failing the workflow.
test('check.baseline accepts only the literal true', () => {
  assert.equal(checked({ command: 'npm test', baseline: true }).check!.baseline, true);
  assert.equal('baseline' in checked({ command: 'npm test' }).check!, false, 'absent means unset');
  assert.equal('baseline' in checked({ command: 'npm test', baseline: false }).check!, false);
  assert.equal('baseline' in checked({ command: 'npm test', baseline: 'true' }).check!, false, 'a string is dropped');
  assert.equal('baseline' in checked({ command: 'npm test', baseline: 1 }).check!, false, 'a number is dropped');
});

test('a judge fills its defaults from the stage and from JUDGE_DEFAULTS', () => {
  const s = checked({ judge: {} }, { model: 'opus' });
  const judge = s.check!.judge!;
  assert.equal(judge.model, 'opus');
  assert.equal(judge.prompt, JUDGE_DEFAULTS.prompt);
  assert.deepEqual(judge.allowedTools, ['Read', 'Glob', 'Grep', 'Bash']);
  assert.equal(judge.maxTurns, 40);
  assert.equal(judge.timeoutMin, 20);
  assert.equal(s.check!.command, undefined);
});

test('a judge can never be given write tools', () => {
  const s = checked({ judge: { allowedTools: ['Read', 'Edit', 'Write', 'Bash(npm test)'] } });
  assert.deepEqual(s.check!.judge!.allowedTools, ['Read', 'Bash(npm test)']);
});

test('rounds and onExhausted are clamped to what the runner supports', () => {
  assert.equal(checked({ command: 'npm test', rounds: 99 }).check!.rounds, 5);
  assert.equal(checked({ command: 'npm test', rounds: 0 }).check!.rounds, 1);
  assert.equal(checked({ command: 'npm test', rounds: 'three' }).check!.rounds, 2);
  assert.equal(checked({ command: 'npm test', onExhausted: 'human' }).check!.onExhausted, 'human');
  assert.equal(checked({ command: 'npm test', onExhausted: 'shrug' }).check!.onExhausted, 'fail');
});

test('a check is rejected when it has neither a command nor a judge, or a bad command', () => {
  assert.throws(() => checked({}), /a command, a judge, or both/);
  assert.throws(() => checked({ command: '   ', judge: false }), /a command, a judge, or both/);
  assert.throws(() => checked({ command: 'npm test\nrm -rf /' }), /single line/);
  assert.throws(() => checked({ command: 'x'.repeat(201) }), /capped at 200/);
  assert.throws(() => checked('npm test'), /check is not an object/);
});

test('a check with both a command and a judge survives a YAML round trip', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [
      { id: 'plan', prompt: 'plan' },
      {
        id: 'implement',
        prompt: 'implement',
        check: { command: 'npm test', judge: { model: 'opus', prompt: 'judge it' }, rounds: 3, onExhausted: 'human' },
      },
    ],
  });
  const back = workflowFromYaml(workflowToYaml(wf));
  assert.deepEqual(back, wf);
  assert.equal(back.stages[1].check!.judge!.prompt, 'judge it');
});

// seedBuiltinWorkflows swallows a bad seed file with a console.error and moves
// on, so a typo in one would otherwise go unnoticed until a new project silently
// came up without it.
test('every builtin seed workflow parses as valid YAML', () => {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../seed-workflows');
  const files = fs.readdirSync(dir).filter(f => /\.ya?ml$/i.test(f));
  assert.equal(files.includes('feature-parallel.yaml'), false, 'parallel stages are gone; the seed must be too');
  for (const f of files) {
    const wf = workflowFromYaml(fs.readFileSync(path.join(dir, f), 'utf8'));
    assert.ok(wf.name, `${f}: missing name`);
    assert.ok(wf.stages.length, `${f}: no stages`);
  }
});

// The build stage of each builtin that changes code is judged before it counts
// as done. Since docs/workflow-speed-plan.md, Phase 2, a command check
// (typecheck/the suite) runs first, at no model cost. Since 2026-09-07 the
// judge's findings get up to five fix rounds and the run carries on when they
// are used up: a person is asked only through the judge's "decision" field
// (checks.ts), never for a list of fixable findings. The judge names no model
// of its own any more, so it follows whatever the stage's rung resolves to
// (docs/workflow-simplification-plan.md, Phase 3) - which the schema records as
// the stage's model, since a rung is only read at run time.
test('the builtin Feature and Fix workflows judge their build stage', () => {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../seed-workflows');
  for (const [file, stageId] of [
    ['feature.yaml', 'implement'],
    ['fix.yaml', 'fix'],
  ]) {
    const wf = workflowFromYaml(fs.readFileSync(path.join(dir, file), 'utf8'));
    const stage = wf.stages.find(s => s.id === stageId);
    assert.ok(stage?.check?.judge, `${file}: "${stageId}" has no judge`);
    assert.deepEqual(
      {
        followsTheStage: stage.check.judge.model === stage.model,
        rounds: stage.check.rounds,
        onExhausted: stage.check.onExhausted,
        tools: stage.check.judge.allowedTools,
      },
      { followsTheStage: true, rounds: 5, onExhausted: 'continue', tools: ['Read', 'Glob', 'Grep', 'Bash'] },
      file,
    );
  }
});

test('a check may name an escalation: a stronger model and/or effort from the second round on', () => {
  const base = (escalate: unknown) => ({
    name: 'F',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      {
        id: 'implement',
        title: 'Implement',
        model: 'sonnet',
        prompt: 'do it',
        check: { command: 'npm test', escalate },
      },
    ],
  });
  const both = normalizeWorkflow(base({ model: 'opus', effort: 'high' })).stages[0].check!;
  const sameModel = normalizeWorkflow(base({ model: 'sonnet', effort: 'max' })).stages[0].check!;
  const empty = normalizeWorkflow(base({ model: '', effort: '' })).stages[0].check!;
  assert.deepEqual(
    { both: both.escalate, sameModel: sameModel.escalate, empty: empty.escalate },
    {
      both: { model: 'opus', effort: 'high' },
      sameModel: { effort: 'max' }, // the stage's own model is not an escalation
      empty: undefined,
    },
  );
  assert.throws(
    () => normalizeWorkflow(base({ effort: 'extreme' })),
    /escalate\.effort must be one of low, medium, high, xhigh, max/,
  );
  assert.match(workflowToYaml(normalizeWorkflow(base({ model: 'opus' }))), /escalate:\n\s+model: opus/);
});

// ---------- memory categories (docs/memory-categories-plan.md, Phase 2) ----------

test('a stage with valid memory.categories carries them, unknown names are dropped, and an empty result omits the key', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [
      { id: 'sync', prompt: 'sync main', memory: { categories: ['git', 'not-a-real-category'] } },
      { id: 'plan', prompt: 'plan the work', memory: { categories: ['not-a-real-category'] } },
      { id: 'implement', prompt: 'implement the plan' },
    ],
  });
  assert.deepEqual(wf.stages[0].memory, { categories: ['git'] });
  assert.equal('memory' in wf.stages[1], false, 'nothing valid left means the key is omitted');
  assert.equal('memory' in wf.stages[2], false, 'a stage that never named memory carries no key');
});

test('an explicitly empty memory.categories survives as [] and round-trips, meaning the stage wants no memory', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'sync', prompt: 'sync main', memory: { categories: [] } }],
  });
  assert.deepEqual(wf.stages[0].memory, { categories: [] });
  assert.deepEqual(workflowFromYaml(workflowToYaml(wf)), wf);
});

test('memory.categories round-trips through YAML, and a YAML without the field parses to a stage without it', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'sync', prompt: 'sync main', memory: { categories: ['git', 'testing'] } }],
  });
  assert.deepEqual(workflowFromYaml(workflowToYaml(wf)), wf);

  const plain = normalizeWorkflow({ name: 'Feature', stages: [{ id: 'sync', prompt: 'sync main' }] });
  assert.deepEqual(workflowFromYaml(workflowToYaml(plain)), plain);
  assert.equal(workflowToYaml(plain).includes('memory'), false);
});

test('reflection.focus carries valid categories, drops unknown ones, and is omitted when nothing valid is named', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'plan', prompt: 'plan' }],
    reflection: { model: 'haiku', focus: ['git', 'not-a-real-category'] },
  });
  assert.deepEqual(wf.reflection, { model: 'haiku', focus: ['git'] });

  const noFocus = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'plan', prompt: 'plan' }],
    reflection: { model: 'haiku', focus: ['not-a-real-category'] },
  });
  assert.equal(noFocus.reflection !== false && 'focus' in noFocus.reflection, false);

  const untouched = normalizeWorkflow({ name: 'Feature', stages: [{ id: 'plan', prompt: 'plan' }] });
  assert.deepEqual(untouched.reflection, { model: 'haiku' });
  assert.deepEqual(workflowFromYaml(workflowToYaml(wf)), wf);
});

// ---------- the model ladder (docs/workflow-simplification-plan.md, Phase 3) ----------

test('a stage may name a rung instead of a model, and junk in the field is dropped', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [
      { id: 'plan', prompt: 'plan the work', rung: 'think' },
      { id: 'implement', prompt: 'implement it', rung: ' build ' },
      { id: 'verify', prompt: 'verify it', rung: 'turbo' },
      { id: 'sync', prompt: 'sync main' },
    ],
  });
  assert.deepEqual(
    wf.stages.map(s => s.rung),
    ['think', 'build', undefined, undefined],
  );
  // A rung does not fail a hand-edited workflow when it is nonsense, and it
  // never leaves a stage without a model: every stage still carries one, so a
  // reader that predates rungs keeps working.
  assert.deepEqual(
    wf.stages.map(s => s.model),
    ['sonnet', 'sonnet', 'sonnet', 'sonnet'],
  );
});

test('a stage that names both a rung and a model keeps the model in the definition, and rungs round-trip', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'plan', prompt: 'plan the work', rung: 'think', model: 'opus', effort: 'max' }],
  });
  assert.deepEqual(
    { rung: wf.stages[0].rung, model: wf.stages[0].model, effort: wf.stages[0].effort },
    { rung: 'think', model: 'opus', effort: 'max' },
  );
  assert.deepEqual(workflowFromYaml(workflowToYaml(wf)), wf);

  // A workflow that never mentions a rung round-trips with no `rung` key at all.
  const plain = normalizeWorkflow({ name: 'Feature', stages: [{ id: 'plan', prompt: 'plan' }] });
  assert.equal(workflowToYaml(plain).includes('rung'), false);
  assert.deepEqual(workflowFromYaml(workflowToYaml(plain)), plain);
});

test("a judge that names no model of its own still carries the stage's, so the runner can resolve it", () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'implement', prompt: 'do it', rung: 'build', check: { judge: { prompt: 'review it' } } }],
  });
  assert.equal(wf.stages[0].check!.judge!.model, wf.stages[0].model);
});

// ---------- presets (docs/workflow-simplification-plan.md, Phase 3) ----------

test('a stage that extends a preset resolves every field of that preset', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'plan', title: 'Plan', extends: 'plan' }],
  });
  const stage = wf.stages[0];
  const preset = STAGE_PRESETS.plan;
  assert.equal(stage.rung, preset.rung);
  assert.equal(stage.gate, preset.gate);
  assert.equal(stage.permissionMode, preset.permissionMode);
  assert.deepEqual(stage.allowedTools, preset.allowedTools);
  assert.equal(stage.maxTurns, preset.maxTurns);
  assert.equal(stage.timeoutMin, preset.timeoutMin);
  assert.equal(stage.prompt, preset.prompt);
  // `extends` itself never reaches the built WorkflowDef.
  assert.equal('extends' in stage, false);
});

test("a stage's own keys override the preset's, key by key", () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'implement', extends: 'implement', maxTurns: 12, gate: 'human' }],
  });
  const stage = wf.stages[0];
  assert.equal(stage.maxTurns, 12);
  assert.equal(stage.gate, 'human');
  // Everything the stage did not name still comes from the preset.
  assert.equal(stage.rung, STAGE_PRESETS.implement.rung);
  assert.equal(stage.check?.command, STAGE_PRESETS.implement.check?.command);
});

test("a stage's own prompt is appended to the preset's, with a blank line between", () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'verify', extends: 'verify', prompt: 'Also check the mobile layout.' }],
  });
  assert.equal(wf.stages[0].prompt, `${STAGE_PRESETS.verify.prompt}\n\nAlso check the mobile layout.`);
});

test("a stage that extends a preset but adds no prompt of its own gets exactly the preset's prompt", () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'investigate', extends: 'investigate' }],
  });
  assert.equal(wf.stages[0].prompt, STAGE_PRESETS.investigate.prompt);
});

test('extends naming an unknown preset fails validation and names it', () => {
  assert.throws(
    () =>
      normalizeWorkflow({
        name: 'Feature',
        stages: [{ id: 'plan', extends: 'not-a-real-preset' }],
      }),
    /not-a-real-preset/,
  );
});

test('a stage with no extends is unchanged', () => {
  const wf = normalizeWorkflow({
    name: 'Feature',
    stages: [{ id: 'plan', prompt: 'plan the work', model: 'opus' }],
  });
  assert.deepEqual(wf.stages[0], {
    id: 'plan',
    title: 'plan',
    model: 'opus',
    permissionMode: 'acceptEdits',
    allowedTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'],
    gate: 'auto',
    retry: 0,
    maxTurns: 60,
    timeoutMin: 25,
    prompt: 'plan the work',
  });
});
