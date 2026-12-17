import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import crypto from 'node:crypto';
import { PROJECTS_DIR } from '../env.js';
import { one, run as exec, setSetting } from '../db.js';
import { makeOwner, makeProject, makeTask, mockClaude } from '../test/fixtures.js';
import type { ClaudeResult } from './claude.js';
import * as taskUpdates from './taskUpdates.js';
import * as spec from './spec.js';
import * as docs from './docs.js';
import * as fold from './fold.js';

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

function mockReply(result: Partial<ClaudeResult>) {
  runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: true, ...result }), cancel: vi.fn() });
}

const marker = (description: string) => `Here is the rewrite.\n\nFRIDAY_FOLDED_SPEC ${JSON.stringify({ description })}`;

beforeEach(() => runClaude.mockReset());

const cleanup: number[] = [];
afterEach(() => {
  for (const id of cleanup.splice(0)) exec('DELETE FROM projects WHERE id = ?', id);
});

function newTask(): number {
  const dir = `fold-${crypto.randomUUID()}`;
  const owner = makeOwner();
  const { id: projectId } = makeProject({ dir, onDisk: true, name: dir, owner: owner.id });
  cleanup.push(projectId);
  return makeTask(projectId, {
    title: 'Fix the login loop',
    description: 'the original spec',
    status: 'review',
    createdBy: owner.id,
    position: 1000,
  }).id;
}

// The fold agent is one of the built-in agents an admin can re-point in Settings.
test('the fold runs as the model and effort chosen for it in Settings', async () => {
  const taskId = newTask();
  const u = taskUpdates.addUpdate(taskId, 'also support dark mode', 'manual');
  setSetting('builtin_agents', JSON.stringify({ fold: { model: 'opus', effort: 'high' } }));
  try {
    mockReply({ resultText: marker('the original spec, now covering dark mode') });
    await fold.proposeFold(taskId, [u.id]);
    const opts = runClaude.mock.calls[0][0];
    assert.equal(opts.model, 'opus');
    assert.equal(opts.effort, 'high');
  } finally {
    exec(`DELETE FROM settings WHERE key = 'builtin_agents'`);
  }
});

test('proposing a fold never writes anything - it only drafts', async () => {
  const taskId = newTask();
  const u = taskUpdates.addUpdate(taskId, 'also support dark mode', 'manual');
  mockReply({ resultText: marker('the original spec, now covering dark mode') });

  const proposal = await fold.proposeFold(taskId, [u.id]);
  assert.equal(proposal.current_description, 'the original spec');
  assert.equal(proposal.proposed_description, 'the original spec, now covering dark mode');
  assert.deepEqual(proposal.update_ids, [u.id]);
  // No version has ever been recorded for this task, so the truthful v1 (its
  // pre-change state) is backdated in ahead of the fold - see spec.record.
  assert.equal(proposal.next_version, 2);

  // Nothing landed: the task's description and the update are exactly as before.
  assert.equal(one<any>('SELECT description FROM tasks WHERE id = ?', taskId)!.description, 'the original spec');
  assert.equal(taskUpdates.openUpdates(taskId).length, 1);
  assert.equal(spec.listVersions(taskId).length, 0);
});

test('the read-only agent runs in the project folder with no worktree and no write tools', async () => {
  const taskId = newTask();
  const u = taskUpdates.addUpdate(taskId, 'note', 'manual');
  mockReply({ resultText: marker('rewritten') });
  await fold.proposeFold(taskId, [u.id]);

  const [opts] = runClaude.mock.calls[0];
  assert.deepEqual(opts.allowedTools, ['Read', 'Glob', 'Grep']);
  assert.ok(!opts.cwd.includes('worktree'));
  assert.equal(
    opts.cwd,
    path.join(
      PROJECTS_DIR,
      one<any>('SELECT dir FROM projects WHERE id = (SELECT project_id FROM tasks WHERE id = ?)', taskId)!.dir,
    ),
  );
  assert.match(opts.prompt, /note/);
});

test('an update belonging to another task cannot be folded here', async () => {
  const taskId = newTask();
  const otherTaskId = newTask();
  const foreign = taskUpdates.addUpdate(otherTaskId, "not this task's business", 'manual');
  await assert.rejects(fold.proposeFold(taskId, [foreign.id]), /select at least one open update/);
  assert.equal(runClaude.mock.calls.length, 0);
});

test('a reply without the marker fails clearly rather than saving garbage', async () => {
  const taskId = newTask();
  const u = taskUpdates.addUpdate(taskId, 'note', 'manual');
  mockReply({ resultText: 'I thought about it but forgot the marker.' });
  await assert.rejects(fold.proposeFold(taskId, [u.id]), /no usable draft/);
});

test('saveFold records one new version with source fold and folds exactly the selected updates', () => {
  const taskId = newTask();
  const a = taskUpdates.addUpdate(taskId, 'update a', 'manual');
  const b = taskUpdates.addUpdate(taskId, 'update b', 'manual');
  const untouched = taskUpdates.addUpdate(taskId, 'update c, left alone', 'manual');

  const version = fold.saveFold(taskId, [a.id, b.id], 'the folded spec text', 42);
  // Backdated v1 (the pre-change state) plus this fold makes v2 - see spec.record.
  assert.equal(version.version, 2);
  assert.equal(version.source, 'fold');
  assert.match(version.reason, new RegExp(`#${a.id}.*#${b.id}`));

  const rows = taskUpdates.listUpdates(taskId);
  assert.equal(rows.find(r => r.id === a.id)!.status, 'folded');
  assert.equal(rows.find(r => r.id === a.id)!.folded_into_version, 2);
  assert.equal(rows.find(r => r.id === b.id)!.folded_into_version, 2);
  // Not selected, not touched.
  assert.equal(rows.find(r => r.id === untouched.id)!.status, 'open');
  assert.equal(rows.find(r => r.id === untouched.id)!.folded_into_version, null);

  assert.equal(one<any>('SELECT description FROM tasks WHERE id = ?', taskId)!.description, 'the folded spec text');
});

test('saving with an empty description is refused, and folds nothing', () => {
  const taskId = newTask();
  const u = taskUpdates.addUpdate(taskId, 'note', 'manual');
  assert.throws(() => fold.saveFold(taskId, [u.id], '   ', null), /empty/);
  assert.equal(taskUpdates.openUpdates(taskId).length, 1);
  assert.equal(spec.listVersions(taskId).length, 0);
});

// A textarea invites long notes (task #101's "Refine with AI and insert"); the
// per-update cap in the prompt was raised from 2000 to 6000 so a longer note is
// not silently clipped before the agent ever sees it.
test('a note past 2000 chars but under 6000 reaches the fold agent whole', async () => {
  const taskId = newTask();
  const body = `start-marker-${'x'.repeat(3000)}-end-marker`;
  const u = taskUpdates.addUpdate(taskId, body, 'manual');
  mockReply({ resultText: marker('rewritten') });

  await fold.proposeFold(taskId, [u.id]);
  const [opts] = runClaude.mock.calls[0];
  assert.match(opts.prompt, /start-marker-x+-end-marker/);
  assert.doesNotMatch(opts.prompt, /\.\.\.\[truncated\]/);
});

// An update that names a document with @doc:<slug> hands it to the fold agent, so
// the rewritten spec can draw on what the update points at.
test('an update that names a document hands it to the fold agent as a file', async () => {
  const taskId = newTask();
  const projectId = one<any>('SELECT project_id FROM tasks WHERE id = ?', taskId)!.project_id;
  docs.createNote(projectId, { title: 'API spec', content: '# API', userId: null });
  const u = taskUpdates.addUpdate(taskId, 'take the field names from @doc:api-spec', 'manual');
  mockReply({ resultText: marker('the original spec, with the field names from the API spec') });

  await fold.proposeFold(taskId, [u.id]);
  const [opts] = runClaude.mock.calls[0];
  assert.match(opts.prompt, /## Referenced documents/);
  assert.match(opts.prompt, /- @doc:api-spec: .*api-spec\.md - API spec \(text\/markdown\)/);
});
