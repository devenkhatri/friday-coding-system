import { test, beforeEach, afterEach, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { insert, run as exec } from '../db.js';
import { nowIso } from '../util.js';
import * as attachments from './attachments.js';
import * as evidence from './evidence.js';

// A recorded flow arrives as a directory the agent points at: a manifest it
// wrote, naming files it chose. Same rules as plain evidence - inside the
// worktree only, missing files dropped, caps - plus the set itself, which is
// never overwritten by a later one.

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
const stage = { id: 'verify', title: 'Verify in browser' } as any;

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
  exec('DELETE FROM evidence_sets WHERE task_id = ?', taskId);
  exec('DELETE FROM attachments WHERE owner_kind = ? AND owner_id = ?', 'task', taskId);
  exec('DELETE FROM projects WHERE id = ?', projectId);
});

// Collecting evidence is hostile-input handling: agent-authored JSON pointing at
// agent-chosen paths. Driven by run id so its rules are exercised directly.
const collect = (items: unknown, round: number | null = null) => collectEvidence(getRun(runId)!, stage, items, round);
const saved = () => attachments.listFor('task', taskId).filter(a => a.kind === 'evidence');

// A flow the way the helper of the verification plan writes one: a manifest
// beside its screenshots and recording.
function writeFlow(dir: string, manifest: Record<string, unknown>, files: Record<string, string> = {}) {
  fs.mkdirSync(path.join(worktree, dir), { recursive: true });
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(worktree, dir, name), body);
  fs.writeFileSync(path.join(worktree, dir, 'manifest.json'), JSON.stringify(manifest));
}

const DROPDOWN = {
  flow: 'Profile dropdown opens from the dashboard',
  target: { kind: 'web', url: 'http://127.0.0.1:4611' },
  video: 'flow.webm',
  summary: 'Both menu items are there.',
  steps: [
    { name: 'Open dashboard', screenshot: '01.png', at: 0 },
    { name: 'Click the profile button', screenshot: '02.png', at: 2.4 },
    { name: 'Dropdown shows Settings and Sign out', screenshot: '03.png', at: 3.1, status: 'passed' },
  ],
};
const DROPDOWN_FILES = { 'flow.webm': 'fake-webm', '01.png': 'p1', '02.png': 'p2', '03.png': 'p3' };

test('a recorded flow becomes a set: its steps, their screenshots, and the recording, all tagged with the set', () => {
  writeFlow('e2e-evidence', DROPDOWN, DROPDOWN_FILES);

  assert.equal(collect([{ dir: 'e2e-evidence', manifest: 'manifest.json' }], 2), 4);

  const [set] = evidence.listSets(taskId);
  const files = saved();
  assert.deepEqual(
    {
      flow: set.flow,
      status: set.status,
      target: set.target,
      summary: set.summary,
      runId: set.run_id,
      stageId: set.stage_id,
      round: set.round,
      steps: set.steps.map(s => `${s.name}@${s.at}:${s.status}:${s.attachment_id != null ? 'shot' : 'no shot'}`),
      videoIsWebm: files.find(f => f.id === set.video_attachment_id)?.media_type,
      allTagged: files.every(
        f => f.set_id === set.id && f.run_id === runId && f.stage_id === 'verify' && f.round === 2,
      ),
      stepTitles: set.steps.map(s => files.find(f => f.id === s.attachment_id)?.title),
    },
    {
      flow: 'Profile dropdown opens from the dashboard',
      status: 'passed',
      target: { kind: 'web', url: 'http://127.0.0.1:4611' },
      summary: 'Both menu items are there.',
      runId,
      stageId: 'verify',
      round: 2,
      steps: [
        'Open dashboard@0:passed:shot',
        'Click the profile button@2.4:passed:shot',
        'Dropdown shows Settings and Sign out@3.1:passed:shot',
      ],
      videoIsWebm: 'video/webm',
      allTagged: true,
      stepTitles: ['Open dashboard', 'Click the profile button', 'Dropdown shows Settings and Sign out'],
    },
  );
});

test('a failed step fails the set, and a step whose screenshot is missing keeps its place without a picture', () => {
  writeFlow(
    'ev',
    {
      flow: 'Sign out',
      steps: [
        { name: 'Open menu', screenshot: 'a.png', at: 0 },
        {
          name: 'Sign out item present',
          screenshot: 'never-taken.png',
          at: 1.5,
          status: 'failed',
          error: 'Sign out item not found',
        },
      ],
    },
    { 'a.png': 'a' },
  );

  assert.equal(collect([{ dir: 'ev' }]), 1);
  const [set] = evidence.listSets(taskId);
  assert.equal(set.status, 'failed');
  assert.equal(set.video_attachment_id, null);
  assert.deepEqual(
    set.steps.map(s => [s.status, s.attachment_id != null, s.error]),
    [
      ['passed', true, null],
      ['failed', false, 'Sign out item not found'],
    ],
  );
});

test('a rerun records a new set beside the old one, newest first', () => {
  writeFlow('ev', { flow: 'First try', steps: [{ name: 'Open', screenshot: 'a.png' }] }, { 'a.png': 'a' });
  collect([{ dir: 'ev' }], 1);
  writeFlow('ev', { flow: 'Second try', steps: [{ name: 'Open', screenshot: 'a.png' }] }, { 'a.png': 'a2' });
  collect([{ dir: 'ev' }], 2);

  const sets = evidence.listSets(taskId);
  assert.deepEqual(
    sets.map(s => [s.flow, s.round]),
    [
      ['Second try', 2],
      ['First try', 1],
    ],
  );
  assert.notEqual(sets[0].steps[0].attachment_id, sets[1].steps[0].attachment_id);
});

test('paths in a manifest cannot climb out of the evidence directory', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-secret-'));
  made.push(outside);
  fs.writeFileSync(path.join(outside, 'id_rsa.txt'), 'PRIVATE KEY');
  fs.writeFileSync(path.join(worktree, 'root.txt'), 'in the worktree but outside the flow');
  writeFlow(
    'ev',
    {
      flow: 'Sneaky',
      video: path.join(outside, 'id_rsa.txt'),
      steps: [
        { name: 'up', screenshot: '../root.txt' },
        { name: 'abs', screenshot: path.join(outside, 'id_rsa.txt') },
        { name: 'fine', screenshot: 'ok.png' },
      ],
    },
    { 'ok.png': 'ok' },
  );

  assert.equal(collect([{ dir: 'ev' }]), 1);
  const [set] = evidence.listSets(taskId);
  assert.deepEqual(
    set.steps.map(s => s.attachment_id != null),
    [false, false, true],
  );
  assert.equal(set.video_attachment_id, null);
  assert.deepEqual(
    saved().map(a => a.filename),
    ['ok.png'],
  );
});

test('a directory outside the worktree, or one without a readable manifest, records nothing at all', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-outside-'));
  made.push(outside);
  fs.writeFileSync(path.join(outside, 'manifest.json'), JSON.stringify({ flow: 'x', steps: [] }));
  fs.mkdirSync(path.join(worktree, 'broken'));
  fs.writeFileSync(path.join(worktree, 'broken', 'manifest.json'), '{not json');

  assert.equal(collect([{ dir: outside }, { dir: '../..' }, { dir: 'broken' }, { dir: 'never-made' }]), 0);
  assert.equal(evidence.listSets(taskId).length, 0);
  assert.equal(saved().length, 0);
});

test('a manifest with nothing to show is an error set, not a passed one', () => {
  writeFlow('ev', { flow: 'Empty', steps: [] });
  assert.equal(collect([{ dir: 'ev' }]), 0);
  assert.equal(evidence.listSets(taskId)[0].status, 'error');
});

test('an agent cannot bury the ticket under a recorded flow', () => {
  const files: Record<string, string> = {};
  const steps = Array.from({ length: 70 }, (_, i) => {
    files[`s${i}.png`] = `p${i}`;
    return { name: `step ${i}`, screenshot: `s${i}.png` };
  });
  writeFlow('ev', { flow: 'Long', steps }, files);

  assert.equal(collect([{ dir: 'ev' }]), evidence.MAX_SET_FILES);
  const [set] = evidence.listSets(taskId);
  assert.equal(set.steps.length, evidence.MAX_STEPS);
  assert.equal(set.steps.filter(s => s.attachment_id != null).length, evidence.MAX_SET_FILES);
});

test('plain evidence is tagged with the run, stage and round too', () => {
  fs.writeFileSync(path.join(worktree, 'shot.png'), 'fake');
  collect(
    [
      { title: 'After the fix', path: 'shot.png' },
      { title: 'Tests', text: '3 passed' },
    ],
    1,
  );
  const files = saved();
  assert.equal(files.length, 2);
  assert.ok(files.every(f => f.run_id === runId && f.stage_id === 'verify' && f.round === 1 && f.set_id === null));
});

const MB = 1024 * 1024;
const sparse = (name: string, bytes: number) => {
  const file = path.join(worktree, 'big', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
  fs.truncateSync(file, bytes);
};

test('a 30 MB rendered cut is kept under the media cap, while a 30 MB still is refused with a notice', () => {
  sparse('cut.mp4', 30 * MB);
  sparse('huge.png', 30 * MB);
  fs.writeFileSync(
    path.join(worktree, 'big', 'manifest.json'),
    JSON.stringify({ flow: 'Cut', video: 'cut.mp4', steps: [{ name: 'Scene', screenshot: 'huge.png' }] }),
  );

  assert.equal(collect([{ dir: 'big' }]), 1);
  const [set] = evidence.listSets(taskId);
  assert.equal(set.status, 'passed');
  assert.ok(set.video_attachment_id != null);
  assert.equal(attachments.get(set.video_attachment_id)?.bytes, 30 * MB);
  assert.equal(set.steps[0].attachment_id, null);
  assert.match(set.summary ?? '', /huge\.png was not kept: it is 30 MB and the limit is 25 MB/);
});

test('a video over the media cap is a failed set with a message, never a silent drop', () => {
  sparse('cut.mp4', attachments.MAX_MEDIA_BYTES + 1);
  fs.writeFileSync(path.join(worktree, 'big', 'manifest.json'), JSON.stringify({ flow: 'Cut', video: 'cut.mp4' }));

  collect([{ dir: 'big' }]);
  const [set] = evidence.listSets(taskId);
  assert.equal(set.status, 'failed');
  assert.equal(set.video_attachment_id, null);
  assert.match(set.summary ?? '', /cut\.mp4 was not kept: it is 500 MB and the limit is 500 MB/);
});

test('the set byte cap still applies, and names what it left out', { timeout: 60_000 }, () => {
  sparse('cut.mp4', attachments.MAX_MEDIA_BYTES);
  const steps = [1, 2, 3, 4, 5].map(n => ({ name: `Scene ${n}`, screenshot: `s${n}.png` }));
  for (const s of steps) sparse(s.screenshot, 24 * MB);
  fs.writeFileSync(
    path.join(worktree, 'big', 'manifest.json'),
    JSON.stringify({ flow: 'Cut', video: 'cut.mp4', steps }),
  );

  collect([{ dir: 'big' }]);
  const [set] = evidence.listSets(taskId);
  assert.equal(set.steps.filter(s => s.attachment_id != null).length, 4);
  assert.match(set.summary ?? '', /s5\.png was not kept: the set is limited to 600 MB in total/);
});
