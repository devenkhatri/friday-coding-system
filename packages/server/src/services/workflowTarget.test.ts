import { test, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workflowFromYaml, workflowToYaml, normalizeWorkflow, type WorkflowDef } from '../workflow-schema.js';
import { cleanupProject, defaultWorkflowDef, makeProject, makeRun, makeTask, makeWorkflow } from '../test/fixtures.js';
import { targetOf, taskTarget } from './workflowTarget.js';
import { withCutEvidence } from './runner/videoWorkspace.js';
import type { RunRow } from './runner/state.js';

// A workflow's target (docs/video-plan.md, Sub-project 2): what the schema
// keeps of it, how a task's target is read, and which finished stage's cut is
// offered as evidence when its marker named none.

const scratch: string[] = [];
const projects: number[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  for (const id of projects.splice(0)) cleanupProject(id);
});

const videoDef = (): WorkflowDef => ({ ...defaultWorkflowDef('Video'), target: 'video' });

test("the schema keeps target 'video', round-trips it through YAML, and reads anything else as code", () => {
  const video = normalizeWorkflow(videoDef());
  const back = workflowFromYaml(workflowToYaml(video));
  const code = normalizeWorkflow(defaultWorkflowDef());
  assert.deepEqual(
    {
      video: back.target,
      yamlNamesIt: /^target: video$/m.test(workflowToYaml(video)),
      junk: normalizeWorkflow({ ...defaultWorkflowDef(), target: 'film' }).target,
      explicitCode: 'target' in normalizeWorkflow({ ...defaultWorkflowDef(), target: 'code' }),
      codeYaml: /target/.test(workflowToYaml(code)),
    },
    { video: 'video', yamlNamesIt: true, junk: undefined, explicitCode: false, codeYaml: false },
  );
  assert.deepEqual([targetOf(back), targetOf(code), targetOf(null)], ['video', 'code', 'code']);
});

test("a task's target is its workflow's, or its last run's when it has no workflow", () => {
  const projectId = makeProject().id;
  projects.push(projectId);
  const wf = makeWorkflow(projectId, { name: 'Video', definition: videoDef() });
  const onVideo = makeTask(projectId, { workflowId: wf.id });
  const dynamic = makeTask(projectId);
  const followedUp = makeTask(projectId);
  makeRun(followedUp.id, projectId, null, { workflowDef: { ...defaultWorkflowDef('Follow-up'), target: 'video' } });

  assert.deepEqual(
    [taskTarget(onVideo.id), taskTarget(dynamic.id), taskTarget(followedUp.id)],
    ['video', 'code', 'video'],
  );
});

function cutRun(): RunRow {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-'));
  scratch.push(worktree);
  fs.mkdirSync(path.join(worktree, 'out'));
  fs.writeFileSync(path.join(worktree, 'out', 'manifest.json'), '{}');
  return { worktree } as RunRow;
}

test("a video stage's fresh cut is offered when its marker named no set, and only then", () => {
  const run = cutRun();
  const before = new Date(Date.now() - 60_000).toISOString();
  const after = new Date(Date.now() + 60_000).toISOString();
  const text = [{ title: 'Render log', text: 'ok' }];
  const named = [{ dir: 'elsewhere', manifest: 'manifest.json' }];

  assert.deepEqual(withCutEvidence(run, videoDef(), text, before), [
    ...text,
    { dir: 'out', manifest: 'manifest.json' },
  ]);
  assert.deepEqual(withCutEvidence(run, videoDef(), undefined, before), [{ dir: 'out', manifest: 'manifest.json' }]);
  assert.equal(withCutEvidence(run, videoDef(), named, before), named, 'the stage named its own set');
  assert.equal(withCutEvidence(run, videoDef(), text, after), text, 'a cut older than the stage is a previous one');
  assert.equal(withCutEvidence(run, defaultWorkflowDef(), text, before), text, 'a code stage is left alone');
});
