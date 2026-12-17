import { test } from 'vitest';
import assert from 'node:assert/strict';
import { workflowsRouter } from './workflows.js';
import { makeOwner, makeProject, makeRepo, cleanupProject, withApp } from '../test/fixtures.js';
import { STAGE_PRESETS } from '../services/stagePresets.js';

// "Preview prompt" builds the stage's agent prompt from whatever the editor has
// mid-edit (see workflowsRouter's preview-prompt handler). A stage that names
// `extends` must preview with the preset's fields resolved - the prompt combines
// the preset's mechanics with the stage's own intent - not with the bare
// `{ extends: "..." }` node the editor would otherwise send
// (docs/workflow-simplification-plan.md, Phase 3, "Presets").

const json = (method: string, body: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test('previewing a stage that extends a preset resolves it: the combined prompt and the check come through', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  makeRepo(projectId);
  try {
    await withApp(owner, [workflowsRouter], async base => {
      const stage = { id: 'implement', title: 'Implement', extends: 'implement', prompt: 'Also update the docs.' };
      const res = await fetch(
        `${base}/api/projects/${projectId}/workflows/preview-prompt`,
        json('POST', { workflow: { name: 'Feature', stages: [stage] }, stage }),
      );
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      // The preset's mechanics (from the check's command, folded into the
      // stage instructions block by the runner) plus the stage's own intent.
      assert.match(body.prompt, /Implement the approved plan cleanly/);
      assert.match(body.prompt, /Also update the docs\./);
      assert.ok(
        body.prompt.indexOf('Implement the approved plan cleanly') < body.prompt.indexOf('Also update the docs.'),
        "the preset prompt comes before the stage's own",
      );
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('previewing a stage that extends an unknown preset fails, naming it', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    await withApp(owner, [workflowsRouter], async base => {
      const res = await fetch(
        `${base}/api/projects/${projectId}/workflows/preview-prompt`,
        json('POST', {
          workflow: { name: 'Feature' },
          stage: { id: 'implement', title: 'Implement', extends: 'not-a-real-preset' },
        }),
      );
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.match(body.error, /not-a-real-preset/);
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('validate resolves extends the same way normalizeWorkflow does', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    await withApp(owner, [workflowsRouter], async base => {
      const res = await fetch(
        `${base}/api/workflows/validate`,
        json('POST', {
          definition: {
            name: 'Feature',
            stages: [{ id: 'verify', extends: 'verify' }],
          },
        }),
      );
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.definition.stages[0].prompt, STAGE_PRESETS.verify.prompt);
      assert.equal(body.definition.stages[0].app, true);
    });
  } finally {
    cleanupProject(projectId);
  }
});
