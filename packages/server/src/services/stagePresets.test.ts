import { test } from 'vitest';
import assert from 'node:assert/strict';
import { normalizeWorkflow } from '../workflow-schema.js';
import { STAGE_PRESET_NAMES, STAGE_PRESETS, resolveStageExtends } from './stagePresets.js';

// A preset is "a full StageDef minus id and title" (docs/workflow-simplification-plan.md,
// Phase 3), so every one of them must validate as a complete stage the moment
// those two are added back - exactly what a workflow's `extends` produces.
for (const name of STAGE_PRESET_NAMES) {
  test(`the "${name}" preset validates as a complete stage once id and title are added`, () => {
    const wf = normalizeWorkflow({
      name: 'Preset check',
      stages: [{ id: name, title: name, ...STAGE_PRESETS[name] }],
    });
    const stage = wf.stages[0];
    assert.equal(stage.id, name);
    assert.equal(stage.prompt, STAGE_PRESETS[name].prompt);
    assert.equal(stage.rung, STAGE_PRESETS[name].rung);
  });
}

test('resolveStageExtends leaves a stage with no extends untouched', () => {
  const raw = { id: 'plan', prompt: 'plan the work' };
  assert.equal(resolveStageExtends(raw), raw);
});

test('resolveStageExtends leaves a non-object node for the schema itself to reject', () => {
  assert.equal(resolveStageExtends('not a stage'), 'not a stage');
  assert.equal(resolveStageExtends(null), null);
});

test('resolveStageExtends throws, naming the preset, when it is not one of the four', () => {
  assert.throws(() => resolveStageExtends({ id: 'x', extends: 'bogus' }), /bogus/);
});

test("resolveStageExtends appends the stage's own prompt to the preset's", () => {
  const resolved = resolveStageExtends({ id: 'verify', extends: 'verify', prompt: 'Also check mobile.' }) as {
    prompt: string;
  };
  assert.equal(resolved.prompt, `${STAGE_PRESETS.verify.prompt}\n\nAlso check mobile.`);
});
