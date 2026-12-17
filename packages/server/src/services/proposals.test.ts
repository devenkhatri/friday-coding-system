import { test, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, many, run as dbRun } from '../db.js';
import type { TaskProposalRow, TaskRow } from '../db/rows.js';
import * as proposals from './proposals.js';
import { makeProject, makeProposal, makeRun, makeTask, makeUser } from '../test/fixtures.js';

// The proposals service on its own (docs/autopilot-plan.md, Chunk E1 and E2):
// reading a stage result's list, landing rows under an umbrella, and the three
// ways a row ends. The runner and the counter agent are covered in
// runner.proposals.test.ts; the HTTP surface in routes/proposals.test.ts.

beforeEach(() => {
  for (const t of [
    'task_proposals',
    'decisions',
    'runs',
    'comments',
    'task_deps',
    'task_activity',
    'tasks',
    'projects',
  ])
    dbRun(`DELETE FROM ${t}`);
});

const draft = (title: string, extra: Partial<proposals.ProposalDraft> = {}): proposals.ProposalDraft => ({
  title,
  description: '',
  depends_on: [],
  blocks_me: false,
  ...extra,
});
const taskRow = (id: number): TaskRow => one<TaskRow>('SELECT * FROM tasks WHERE id = ?', id)!;
const person = () => ({ userId: makeUser().id, via: 'person' as const });

test('proposalsFromMarker reads the list, drops untitled rows, caps at six and keeps only earlier positions', () => {
  assert.equal(proposals.proposalsFromMarker(undefined), undefined);
  assert.equal(proposals.proposalsFromMarker('nope'), undefined);
  assert.equal(proposals.proposalsFromMarker([{ description: 'no title' }]), undefined);

  const read = proposals.proposalsFromMarker([
    { title: 'First', description: ' d ', blocks_me: true },
    { title: '   ' },
    { title: 'Second', depends_on: [0, 1, 2, '#41', 'task:42', 'garbage', -1, 1.5] },
    { title: 'Third', depends_on: [2] },
  ])!;
  assert.deepEqual(
    read.map(r => [r.title, r.description, r.blocks_me]),
    [
      ['First', 'd', true],
      ['Second', '', false],
      ['Third', '', false],
    ],
  );
  // Position 1 was the dropped row; 2 is Second itself; both vanish. Third's 2 is
  // Second's old raw index, now position 1.
  assert.deepEqual(read[1].depends_on, [{ index: 0 }, { task: 41 }, { task: 42 }]);
  assert.deepEqual(read[2].depends_on, [{ index: 1 }]);

  const many7 = proposals.proposalsFromMarker(Array.from({ length: 9 }, (_, i) => ({ title: `P${i}` })))!;
  assert.equal(many7.length, proposals.MAX_PER_RESULT);
});

test('the first proposal of a plain task makes an umbrella around it and later ones land beside it, never deeper', () => {
  const project = makeProject();
  const task = makeTask(project.id, { title: 'Plain task', status: 'running', autopilot: true });
  const run = makeRun(task.id, project.id, null, { status: 'running' });
  const source = { id: run.id, project_id: project.id, task_id: task.id };

  const [a] = proposals.record(source, 'implement', [draft('One')]);
  const umbrellaId = taskRow(task.id).parent_id!;
  assert.equal(a.umbrella_id, umbrellaId);
  const umbrella = taskRow(umbrellaId);
  assert.deepEqual([umbrella.title, umbrella.parent_id, umbrella.autopilot_mode], ['Plain task', null, 'on']);
  assert.equal(umbrella.status, 'running', 'the umbrella derives its status from the task it now holds');

  const [b] = proposals.record(source, 'review', [draft('Two')]);
  assert.equal(b.umbrella_id, umbrellaId, 'the second proposal reuses it');
  assert.equal(many('SELECT 1 FROM tasks WHERE parent_id IS NULL').length, 1, 'only one umbrella exists');

  // A sibling proposing lands under the same umbrella too.
  const sibling = makeTask(project.id, { title: 'Sibling', parentId: umbrellaId });
  const [c] = proposals.record({ id: run.id, project_id: project.id, task_id: sibling.id }, 'implement', [
    draft('Three'),
  ]);
  assert.equal(c.umbrella_id, umbrellaId);
});

test('a batch resolves in-batch positions to proposal ids and accept wires the edges', () => {
  const project = makeProject();
  const task = makeTask(project.id, { title: 'Source' });
  const other = makeTask(project.id, { title: 'Existing sibling' });
  const run = makeRun(task.id, project.id, null);
  const umbrellaId = proposals.resolveUmbrella(task.id);
  dbRun('UPDATE tasks SET parent_id = ? WHERE id = ?', umbrellaId, other.id);
  const [a, b] = proposals.record({ id: run.id, project_id: project.id, task_id: task.id }, 'implement', [
    draft('Schema'),
    draft('Endpoint', { depends_on: [{ index: 0 }, { task: other.id }, { task: 99999 }] }),
  ]);
  assert.deepEqual(JSON.parse(b.depends_on), [`proposal:${a.id}`, other.id, 99999]);

  assert.throws(() => proposals.accept(b.id, person()), /accept "Schema" first/);

  const first = proposals.accept(a.id, person(), { title: '  Schema v2 ', description: 'edited' });
  assert.deepEqual([first.title, first.description, first.status], ['Schema v2', 'edited', 'accepted']);
  const second = proposals.accept(b.id, person());
  assert.deepEqual(
    many<{ depends_on_id: number }>(
      'SELECT depends_on_id FROM task_deps WHERE task_id = ? ORDER BY depends_on_id',
      second.created_task_id,
    ).map(d => d.depends_on_id),
    [other.id, first.created_task_id!].sort((x, y) => x - y),
    'the batch mate and the named sibling, but not the task outside the feature',
  );
  assert.equal(taskRow(second.created_task_id!).parent_id, umbrellaId);
  assert.throws(() => proposals.accept(b.id, person()), /already accepted/);
});

test('edited dependencies replace the stored ones and must be siblings; a rejected batch mate drops out', () => {
  const project = makeProject();
  const task = makeTask(project.id, { title: 'Source' });
  const run = makeRun(task.id, project.id, null);
  const source = { id: run.id, project_id: project.id, task_id: task.id };
  const [a, b] = proposals.record(source, 'implement', [draft('A'), draft('B', { depends_on: [{ index: 0 }] })]);
  const umbrellaId = a.umbrella_id!;
  const sibling = makeTask(project.id, { title: 'Sibling', parentId: umbrellaId });
  const stranger = makeTask(project.id, { title: 'Stranger' });

  proposals.reject(a.id, person(), 'Not needed');
  const accepted = proposals.accept(b.id, person(), { depends_on: [sibling.id, stranger.id] });
  assert.deepEqual(accepted.depends_on, [sibling.id], 'only a sibling under the same feature counts');

  assert.throws(() => proposals.reject(a.id, person(), 'again'), /already rejected/);
});

test('a proposal that blocks its proposer never makes the proposer wait on itself twice over', () => {
  const project = makeProject();
  const task = makeTask(project.id, { title: 'Source' });
  const run = makeRun(task.id, project.id, null);
  const [a] = proposals.record({ id: run.id, project_id: project.id, task_id: task.id }, 'implement', [
    draft('Blocker', { blocks_me: true, depends_on: [{ task: task.id }] }),
  ]);
  const accepted = proposals.accept(a.id, person());
  assert.deepEqual(
    many('SELECT task_id, depends_on_id FROM task_deps').map(d => ({ ...d })),
    [{ task_id: task.id, depends_on_id: accepted.created_task_id }],
    'no edge from the new task back to its proposer, which would deadlock both',
  );
});

test('merging folds a duplicate into a task of the same feature as a comment', () => {
  const project = makeProject();
  const task = makeTask(project.id, { title: 'Source' });
  const run = makeRun(task.id, project.id, null);
  const [a, b] = proposals.record({ id: run.id, project_id: project.id, task_id: task.id }, 'implement', [
    draft('Duplicate', { description: 'Export CSV' }),
    draft('Also duplicate'),
  ]);
  const outsider = makeTask(project.id, { title: 'Not in the feature' });
  assert.throws(() => proposals.mergeInto(a.id, outsider.id, person(), ''), /same feature/);

  const merged = proposals.mergeInto(a.id, task.id, person(), 'Already covered.');
  assert.deepEqual([merged.status, merged.merged_into_task_id, merged.reason], ['merged', task.id, 'Already covered.']);
  assert.match(
    one<{ body: string }>(`SELECT body FROM comments WHERE task_id = ? AND kind = 'friday' ORDER BY id DESC`, task.id)!
      .body,
    /Duplicate[\s\S]*Export CSV/,
  );
  assert.equal(proposals.getRow(b.id)!.status, 'pending');
});

test('an umbrella holds at most twenty tasks and listFor reports the ceiling', () => {
  const project = makeProject();
  const umbrella = makeTask(project.id, { title: 'Big' });
  const kids = Array.from({ length: 19 }, (_, i) => makeTask(project.id, { title: `K${i}`, parentId: umbrella.id }));
  const source = kids[0];
  const p1 = makeProposal(project.id, source.id, { umbrellaId: umbrella.id, title: 'Twentieth' });
  const p2 = makeProposal(project.id, source.id, { umbrellaId: umbrella.id, title: 'Twenty-first' });

  proposals.accept(p1.id, person());
  assert.throws(() => proposals.accept(p2.id, person()), /most it may hold/);
  const listed = proposals.listFor(umbrella.id);
  assert.deepEqual([listed.children, listed.ceiling, listed.proposals.length], [20, 20, 2]);
  assert.equal(proposals.pendingCount(project.id), 1);
});

test('recordCreated and recordFollowUp keep one record of tasks nobody proposed through the panel', () => {
  const project = makeProject();
  const lead = makeTask(project.id, { title: 'Lead' });
  const child = makeTask(project.id, { title: 'Spawned', parentId: lead.id });
  const run = makeRun(lead.id, project.id, null);
  const source = { id: run.id, project_id: project.id, task_id: lead.id };

  proposals.recordCreated(source, 'scope', [{ id: child.id, title: 'Spawned', description: 'd', depends_on: [] }]);
  proposals.recordFollowUp(source, 'report', { title: 'File this', description: 'Later' });
  proposals.recordFollowUp(source, 'report', { title: 'File this instead', description: 'Later' });
  const all = many<TaskProposalRow>('SELECT * FROM task_proposals ORDER BY id');
  assert.deepEqual(
    all.map(r => [r.source, r.status, r.title, r.created_task_id]),
    [
      ['lead_spawn', 'accepted', 'Spawned', child.id],
      ['follow_up', 'accepted', 'File this instead', null],
    ],
    'a rerun replaces the follow-up the last attempt left',
  );
  proposals.recordFollowUp(source, 'report', null);
  assert.equal(many('SELECT 1 FROM task_proposals WHERE source = ?', 'follow_up').length, 0);
  assert.equal(proposals.pendingCount(project.id), 0, 'neither is waiting on anyone');
  assert.equal(proposals.listFor(lead.id).proposals.length, 0, 'and the panel lists only what a stage proposed');
});
