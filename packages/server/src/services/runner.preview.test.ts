import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { insert, run as exec } from '../db.js';
import { nowIso } from '../util.js';
import { previewStagePrompt } from './runner.js';
import type { StageDef, WorkflowDef } from '../workflow-schema.js';

// The editor's "Preview prompt": the stage's agent prompt as a run would build
// it, around a real task of the project or a placeholder, without a run and
// without touching the disk.

const stage = (id: string, title: string, prompt: string): StageDef => ({
  id,
  title,
  model: 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: ['Read', 'Edit'],
  gate: 'auto',
  retry: 0,
  maxTurns: 40,
  timeoutMin: 30,
  prompt,
});
const WF: WorkflowDef = {
  name: 'Feature',
  description: '',
  stages: [stage('plan', 'Plan', 'Plan it.'), stage('implement', 'Implement', 'Build the approved plan.')],
  finalize: { commit: true, pr: 'auto' },
  reflection: false,
};

let projectId = 0;
beforeEach(() => {
  projectId = insert('projects', {
    name: `PV ${crypto.randomUUID()}`,
    dir: '/tmp/x',
    created_by: null,
    created_at: nowIso(),
  });
  insert('repos', {
    project_id: projectId,
    name: 'repo',
    path: '/tmp/repo',
    default_branch: 'develop',
    has_remote: 0,
    created_at: nowIso(),
  });
});
afterEach(() => exec('DELETE FROM projects WHERE id = ?', projectId));

test('around a task: the task, the rules on its would-be branch, the stage instructions and the protocols, and nothing written', () => {
  const taskId = insert('tasks', {
    project_id: projectId,
    parent_id: null,
    title: 'Profile menu',
    description: 'Open a dropdown from the avatar.',
    status: 'todo',
    priority: 'P1',
    assignee_id: null,
    workflow_id: null,
    due_date: null,
    position: 1,
    created_by: null,
    created_at: nowIso(),
    updated_at: null,
  });
  const prompt = previewStagePrompt(projectId, WF, WF.stages[1], taskId);
  assert.deepEqual(
    {
      header: /executing stage "Implement" of workflow "Feature"/.test(prompt),
      task:
        /## Task #\d+: Profile menu/.test(prompt) &&
        /Open a dropdown from the avatar\./.test(prompt) &&
        /Priority: P1/.test(prompt),
      branch: /on branch "friday\/1-profile-menu" \(base: "develop"\)/.test(prompt),
      instructions: /## Your stage instructions\nBuild the approved plan\./.test(prompt),
      protocols: /FRIDAY_STAGE_RESULT/.test(prompt),
      noPlanQuestions: !/questions/i.test(prompt.split('## Your stage instructions')[1].split('## Protocols')[0]),
      nothingWritten: !fs.existsSync('/tmp/wt-preview'),
    },
    {
      header: true,
      task: true,
      branch: true,
      instructions: true,
      protocols: true,
      noPlanQuestions: true,
      nothingWritten: true,
    },
  );
});

test('without a task: a placeholder stands in, and the plan stage still gets its questions block', () => {
  const prompt = previewStagePrompt(projectId, WF, WF.stages[0], null);
  assert.match(prompt, /## Task #0: \(the task this workflow runs on\)/);
  assert.match(prompt, /\(its description, as written on the ticket\)/);
  assert.match(prompt, /## Your stage instructions\nPlan it\./);
  assert.ok(prompt.indexOf('Plan it.') < prompt.indexOf('FRIDAY_QUESTION'), 'protocols come after the instructions');
});

test("a task with a run previews on that run's branch and base", () => {
  const taskId = insert('tasks', {
    project_id: projectId,
    parent_id: null,
    title: 'Login bug',
    description: '',
    status: 'done',
    priority: 'P2',
    assignee_id: null,
    workflow_id: null,
    due_date: null,
    position: 1,
    created_by: null,
    created_at: nowIso(),
    updated_at: null,
  });
  insert('runs', {
    task_id: taskId,
    project_id: projectId,
    repo_id: 1,
    workflow_id: null,
    workflow_name: 'Bugfix',
    workflow_def: '{}',
    status: 'done',
    stage_index: 0,
    stages: '[]',
    branch: 'friday/9-login-bug',
    worktree: '/tmp/wt-9',
    base_branch: 'release/2',
    pr_url: null,
    cost_usd: 0,
    error: null,
    started_by: null,
    started_at: nowIso(),
    finished_at: nowIso(),
  });
  const prompt = previewStagePrompt(projectId, WF, WF.stages[1], taskId);
  assert.match(prompt, /on branch "friday\/9-login-bug" \(base: "release\/2"\)/);
});
