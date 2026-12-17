import { test, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { many, one, run as dbRun } from '../db.js';
import { proposalsRouter } from './proposals.js';
import { tasksRouter } from './tasks.js';
import type { BoardData, TaskProposal, TaskProposals } from '@friday/shared';
import {
  cleanupProject,
  makeOwner,
  makeProject,
  makeProposal,
  makeTask,
  makeUser,
  startTestApp,
} from '../test/fixtures.js';

// docs/autopilot-plan.md, Chunk E2: the routes behind the "Proposed tasks" panel.

beforeEach(() => {
  for (const t of ['task_proposals', 'decisions', 'comments', 'task_deps', 'task_activity', 'tasks'])
    dbRun(`DELETE FROM ${t}`);
});

function feature(ownerId: number) {
  const project = makeProject({ owner: ownerId });
  const umbrella = makeTask(project.id, { title: 'The feature' });
  const source = makeTask(project.id, { title: 'A child', parentId: umbrella.id });
  return { project, umbrella, source };
}

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

test("the panel lists an umbrella's proposals, and accept and reject act through the same service", async () => {
  const owner = makeOwner();
  const { project, umbrella, source } = feature(owner.id);
  const a = makeProposal(project.id, source.id, { umbrellaId: umbrella.id, title: 'Add the retry helper' });
  const b = makeProposal(project.id, source.id, { umbrellaId: umbrella.id, title: 'Rewrite it all' });
  const app = await startTestApp([proposalsRouter, tasksRouter], { defaultUserId: owner.id });
  try {
    const listed = (await (await fetch(`${app.baseUrl}/api/tasks/${umbrella.id}/proposals`)).json()) as TaskProposals;
    assert.deepEqual(
      [listed.umbrella_id, listed.proposals.map(p => p.title), listed.children, listed.ceiling],
      [umbrella.id, ['Add the retry helper', 'Rewrite it all'], 1, 20],
    );
    let board = (await (await fetch(`${app.baseUrl}/api/projects/${project.id}/board`)).json()) as BoardData;
    assert.equal(board.pendingProposals, 2, 'the board badge counts what waits for a person');

    const accepted = (await (
      await fetch(
        `${app.baseUrl}/api/tasks/${umbrella.id}/proposals/${a.id}/accept`,
        json({ title: 'Retry helper', depends_on: [source.id] }),
      )
    ).json()) as TaskProposal;
    assert.deepEqual(
      [accepted.status, accepted.title, accepted.decided_via, accepted.decided_by],
      ['accepted', 'Retry helper', 'person', owner.id],
    );
    assert.deepEqual(
      many('SELECT task_id, depends_on_id FROM task_deps').map(d => ({ ...d })),
      [{ task_id: accepted.created_task_id, depends_on_id: source.id }],
    );
    assert.equal(
      one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', accepted.created_task_id)!.status,
      'ready',
    );

    const rejected = (await (
      await fetch(`${app.baseUrl}/api/tasks/${umbrella.id}/proposals/${b.id}/reject`, json({ reason: 'Too big.' }))
    ).json()) as TaskProposal;
    assert.deepEqual([rejected.status, rejected.reason], ['rejected', 'Too big.']);

    board = (await (await fetch(`${app.baseUrl}/api/projects/${project.id}/board`)).json()) as BoardData;
    assert.equal(board.pendingProposals, 0);
    const again = await fetch(`${app.baseUrl}/api/tasks/${umbrella.id}/proposals/${b.id}/accept`, json({}));
    assert.equal(again.status, 409, 'a decided proposal cannot be decided twice');
  } finally {
    await app.close();
    cleanupProject(project.id);
  }
});

test('a proposal is only reachable through its own umbrella and only by a member of the project', async () => {
  const owner = makeOwner();
  const { project, umbrella, source } = feature(owner.id);
  const other = feature(owner.id);
  const p = makeProposal(project.id, source.id, { umbrellaId: umbrella.id });
  const outsider = makeUser();
  const app = await startTestApp([proposalsRouter], { defaultUserId: owner.id });
  try {
    const wrongUmbrella = await fetch(
      `${app.baseUrl}/api/tasks/${other.umbrella.id}/proposals/${p.id}/accept`,
      json({}),
    );
    assert.equal(wrongUmbrella.status, 404);
    const blank = await fetch(`${app.baseUrl}/api/tasks/${umbrella.id}/proposals/${p.id}/accept`, json({ title: '' }));
    assert.equal(blank.status, 400, 'an empty edited title is refused by validation');
    const notMember = await app.fetchAs(outsider.id, `/api/tasks/${umbrella.id}/proposals`);
    assert.equal(notMember.status, 404);
    const missing = await fetch(`${app.baseUrl}/api/tasks/999999/proposals`);
    assert.equal(missing.status, 404);
  } finally {
    await app.close();
    cleanupProject(project.id);
    cleanupProject(other.project.id);
  }
});
