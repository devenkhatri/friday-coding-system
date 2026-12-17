import { test, beforeEach, afterEach, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { insert, run as exec } from '../db.js';
import { nowIso } from '../util.js';
import * as attachments from './attachments.js';

// Evidence arrives as JSON an agent wrote, pointing at paths an agent chose, so
// the collector has to be hostile input handling first and a feature second.

vi.mock('./claude.js', () => ({
  runClaude: vi.fn(),
  killTree: vi.fn(),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
  claudeVersion: () => '1',
}));
const { collectEvidence } = await import('./runner/evidence.js');
const { getRun } = await import('./runner/state.js');

let projectId = 0;
let taskId = 0;
let runId = 0;
let worktree = '';
const made: string[] = [];

const stage = { id: 'test', title: 'Test' } as any;

beforeEach(() => {
  const ownerId = insert('users', {
    email: `ev-${crypto.randomUUID()}@x.com`,
    name: 'O',
    password_hash: null,
    role: 'owner',
    avatar_color: '#000',
    created_at: nowIso(),
  });
  projectId = insert('projects', {
    name: `EV ${crypto.randomUUID()}`,
    dir: '/tmp/x',
    created_by: ownerId,
    created_at: nowIso(),
  });
  const repoId = insert('repos', {
    project_id: projectId,
    name: 'r',
    path: '/tmp/r',
    default_branch: 'main',
    has_remote: 0,
    created_at: nowIso(),
  });
  taskId = insert('tasks', {
    project_id: projectId,
    parent_id: null,
    title: 'T',
    description: '',
    status: 'running',
    priority: 'P2',
    assignee_id: null,
    workflow_id: null,
    due_date: null,
    position: 0,
    created_by: ownerId,
    created_at: nowIso(),
    updated_at: null,
  });
  insert('task_repos', { task_id: taskId, repo_id: repoId });
  worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-wt-'));
  made.push(worktree);
  runId = insert('runs', {
    task_id: taskId,
    project_id: projectId,
    repo_id: repoId,
    workflow_id: null,
    workflow_name: 'Feature',
    workflow_def: '{}',
    status: 'running',
    stage_index: 0,
    stages: '[]',
    branch: 'friday/x',
    worktree,
    base_branch: 'main',
    pr_url: null,
    cost_usd: 0,
    error: null,
    started_by: ownerId,
    started_at: nowIso(),
    finished_at: null,
  });
});

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  exec('DELETE FROM projects WHERE id = ?', projectId);
  exec('DELETE FROM attachments WHERE owner_kind = ? AND owner_id = ?', 'task', taskId);
});

// Collecting evidence is hostile-input handling: agent-authored JSON pointing at
// agent-chosen paths. Driven by run id so its rules are exercised directly.
const collect = (items: unknown) => collectEvidence(getRun(runId)!, stage, items);
const saved = () => attachments.listFor('task', taskId).filter(a => a.kind === 'evidence');

test('a file the stage wrote inside its worktree is kept, with its caption', () => {
  fs.writeFileSync(path.join(worktree, 'shot.png'), Buffer.from('fake-png'));
  assert.equal(collect([{ title: 'Login after the fix', path: 'shot.png' }]), 1);

  const items = saved();
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Login after the fix');
  assert.equal(items[0].media_type, 'image/png');
});

test('captured text is kept as evidence in its own right', () => {
  assert.equal(collect([{ title: 'Test run', text: '14 passed, 0 failed' }]), 1);
  const items = saved();
  assert.equal(items.length, 1);
  assert.equal(items[0].media_type, 'text/plain');
  assert.deepEqual(attachments.readBlob(items[0]).toString(), '14 passed, 0 failed');
});

test('a path outside the worktree is refused, however it is written', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-secret-'));
  made.push(outside);
  fs.writeFileSync(path.join(outside, 'id_rsa.txt'), 'PRIVATE KEY');

  assert.equal(
    collect([
      { title: 'nope', path: '../../../etc/passwd.txt' },
      { title: 'nope', path: path.join(outside, 'id_rsa.txt') },
      { title: 'nope', path: '..' },
    ]),
    0,
  );
  assert.equal(saved().length, 0);
});

test('a path that does not exist is skipped rather than failing the stage', () => {
  assert.equal(collect([{ title: 'missing', path: 'never-written.png' }]), 0);
  assert.equal(saved().length, 0);
});

test('a screen recording is kept as evidence, alongside stills', () => {
  fs.writeFileSync(path.join(worktree, 'demo.mp4'), Buffer.from('fake-mp4'));
  assert.equal(collect([{ title: 'Feature walkthrough', path: 'demo.mp4' }]), 1);

  const items = saved();
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Feature walkthrough');
  assert.equal(items[0].media_type, 'video/mp4');
});

test('a file type that cannot be attached is skipped, and the rest still land', () => {
  fs.writeFileSync(path.join(worktree, 'tool.exe'), 'MZ');
  fs.writeFileSync(path.join(worktree, 'report.txt'), 'all good');
  assert.equal(collect([{ path: 'tool.exe' }, { path: 'report.txt' }]), 1);
  assert.deepEqual(
    saved().map(a => a.filename),
    ['report.txt'],
  );
});

test('no evidence is a normal outcome, not an error', () => {
  assert.equal(collect(undefined), 0);
  assert.equal(collect([]), 0);
  assert.equal(collect('not an array'), 0);
  assert.equal(collect([null, 42, {}]), 0);
});

test('an agent cannot bury the ticket under evidence', () => {
  fs.writeFileSync(path.join(worktree, 'x.txt'), 'x');
  const many = Array.from({ length: 30 }, (_, i) => ({ title: `n${i}`, path: 'x.txt' }));
  assert.equal(collect(many), 8);
});

test('secrets in captured text are redacted before they are stored', () => {
  collect([{ title: 'env', text: 'export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789' }]);
  const body = attachments.readBlob(saved()[0]).toString();
  assert.ok(!body.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), `token should be redacted, got: ${body}`);
});
