import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { workflowFromYaml, type WorkflowDef } from './workflow-schema.js';
import { SEED_WORKFLOWS_DIR } from './env.js';

// The seeds are copied into every new project and are rewritten into existing ones
// by a migration, so a broken one is not a local mistake - it reaches every board.
// These are the properties the whole library has to hold, rather than a snapshot of
// any single workflow's wording.

const files = fs
  .readdirSync(SEED_WORKFLOWS_DIR)
  .filter(f => /\.ya?ml$/i.test(f))
  .sort();
const load = (f: string): WorkflowDef => workflowFromYaml(fs.readFileSync(path.join(SEED_WORKFLOWS_DIR, f), 'utf8'));

// A stage that decides what to do, as opposed to one that carries it out. Naming
// them by id keeps the rule checkable: "reproduce" decides where the fault
// actually lies, which is judgement, not typing.
const THINKING = /^(plan|reproduce|investigate)$/;

// Four builtins since docs/workflow-simplification-plan.md, Phase 2. Dependency
// upgrade and Release prep are marketplace templates now, and Cross-repo change
// and Refactor folded into Feature. Video is the fifth (docs/video-plan.md,
// Sub-project 2).
test('the library is exactly the five builtins, each parsing under its own name', () => {
  const names = files.map(f => load(f).name).sort();
  assert.deepEqual(names, ['Feature', 'Fix', 'Investigate', 'Quick', 'Video']);
});

// docs/video-plan.md, Sub-project 2, "The workflow": the storyboard keeps the
// stage id `plan` so the Plan tab and its gate work unchanged, Produce is gated
// by a person and checked, and nothing opens a pull request or syncs a base
// branch the hidden video workspace does not have on a remote.
test('Video targets the video workspace: a gated storyboard, then a gated and checked Produce, no pull request', () => {
  const video = load('video.yaml');
  const code = files.filter(f => f !== 'video.yaml').map(load);
  assert.deepEqual(
    {
      target: video.target,
      stages: video.stages.map(s => [s.id, s.title, s.rung, s.gate]),
      check: video.stages[1].check && {
        command: video.stages[1].check.command,
        judged: !!video.stages[1].check.judge,
        rounds: video.stages[1].check.rounds,
        onExhausted: video.stages[1].check.onExhausted,
      },
      finalize: video.finalize,
      codeTargets: code.map(d => d.target),
    },
    {
      target: 'video',
      stages: [
        ['plan', 'Storyboard', 'think', 'human'],
        ['produce', 'Produce', 'build', 'human'],
      ],
      check: { command: 'npm run check', judged: true, rounds: 5, onExhausted: 'continue' },
      finalize: { commit: true, pr: 'skip', sync: false },
      codeTargets: [undefined, undefined, undefined, undefined],
    },
  );
  assert.match(video.stages[1].prompt, /"dir": "out", "manifest":\s+"manifest.json"/);
});

// No seed names a model: a stage names a rung of the project's model ladder, so
// swapping the model behind every implement stage is one Settings change
// (docs/workflow-simplification-plan.md, Phase 3).
test('every stage names a rung, and the thinking stages think', () => {
  for (const f of files) {
    const def = load(f);
    for (const stage of def.stages) {
      assert.ok(stage.rung, `${def.name} / ${stage.id} names no rung`);
      if (THINKING.test(stage.id)) {
        assert.equal(stage.rung, 'think', `${def.name} / ${stage.id} decides something, so it should think`);
      }
    }
  }
});

test('a read-only workflow cannot write, commit or open a pull request', () => {
  const investigate = load('investigate.yaml');
  assert.equal(investigate.finalize.commit, false);
  assert.equal(investigate.finalize.pr, 'skip');
  for (const stage of investigate.stages) {
    assert.equal(stage.permissionMode, 'default', `${stage.id} must stay read-only`);
    assert.ok(!stage.allowedTools.includes('Edit'), `${stage.id} must not be able to edit`);
    assert.ok(!stage.allowedTools.includes('Write'), `${stage.id} must not be able to write`);
  }
});

// The merge is a git procedure, not a decision, so it is finalize's job now
// (docs/workflow-simplification-plan.md, Phase 1a): no seed spends a stage - or
// a model call - on it, and an agent only starts when the merge conflicts.
test('every workflow that opens a pull request syncs with its base first, in code rather than in a stage', () => {
  for (const f of files) {
    const def = load(f);
    assert.ok(
      !def.stages.some(s => s.id === 'sync'),
      `${def.name} still carries a sync stage; finalize.sync covers it now`,
    );
    if (def.finalize.pr === 'skip') continue;
    assert.equal(def.finalize.sync, true, `${def.name} opens a PR, so it should sync with its base first`);
  }
});

test('the stages that produce proof ask for evidence', () => {
  // Every workflow with a verification stage should be collecting something a human
  // can look at, otherwise "the tests passed" is just a claim.
  for (const f of files) {
    const def = load(f);
    for (const stage of def.stages) {
      if (!/^(test|verify|prove)$/.test(stage.id)) continue;
      assert.match(
        stage.prompt,
        /evidence/i,
        `${def.name} / ${stage.id} verifies something but never asks for evidence`,
      );
    }
  }
});

test('a human gate sits wherever a workflow commits to something expensive', () => {
  // Not every workflow needs one, but the ones that plan or report do: those
  // are the points where carrying on costs real time or real risk.
  for (const name of ['Feature', 'Investigate']) {
    const def = files.map(load).find(d => d.name === name)!;
    assert.ok(def, `${name} should be one of the seeds`);
    assert.ok(
      def.stages.some(s => s.gate === 'human'),
      `${name} should pause for a human somewhere`,
    );
  }
});
