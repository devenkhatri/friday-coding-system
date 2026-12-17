import { test } from 'vitest';
import assert from 'node:assert/strict';
import { db, insert, many, transaction } from '../db.js';
import { makeProject } from '../test/fixtures.js';

// transaction() is the join-not-nest helper importProject and importTask will
// each wrap their own work in without knowing whether the other already opened
// one. These tests exercise the three behaviours the doc comment on it promises:
// a throw rolls back and rethrows, a swallowed inner throw still commits
// everything because there is only ever one real transaction, and an inner
// throw that reaches the outermost frame rolls back everything, and a return
// value passes through untouched.

function labelIds(projectId: number): number[] {
  return many<{ id: number }>('SELECT id FROM labels WHERE project_id = ?', projectId).map(r => r.id);
}

// ON DELETE CASCADE on labels.project_id (see schema.ts) means deleting the
// project is enough to clean up any label a test left behind, committed or not.
function cleanupProject(projectId: number): void {
  db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
}

test('a throw inside rolls back an insert and rethrows the same error', () => {
  const project = makeProject();
  const boom = new Error('boom');
  try {
    assert.throws(
      () =>
        transaction(() => {
          insert('labels', { project_id: project.id, name: 'rolled-back', color: '#fff' });
          throw boom;
        }),
      (err: unknown) => err === boom,
    );
    assert.deepEqual(labelIds(project.id), []);
  } finally {
    cleanupProject(project.id);
  }
});

test('a nested transaction joins the outer one: a swallowed inner throw still commits everything', () => {
  const project = makeProject();
  try {
    transaction(() => {
      insert('labels', { project_id: project.id, name: 'outer', color: '#fff' });
      try {
        transaction(() => {
          insert('labels', { project_id: project.id, name: 'inner', color: '#fff' });
          throw new Error('inner failure, caught by the outer callback');
        });
      } catch {
        // Swallowed here, not by transaction() - there is only one real
        // transaction (the outer's BEGIN), so nothing to roll back until the
        // outer callback itself throws. It does not, so both inserts commit.
      }
    });
    assert.equal(labelIds(project.id).length, 2);
  } finally {
    cleanupProject(project.id);
  }
});

test('an inner throw that propagates rolls back everything, including the outer insert', () => {
  const project = makeProject();
  const boom = new Error('inner failure, left to propagate');
  try {
    assert.throws(
      () =>
        transaction(() => {
          insert('labels', { project_id: project.id, name: 'outer', color: '#fff' });
          transaction(() => {
            insert('labels', { project_id: project.id, name: 'inner', color: '#fff' });
            throw boom;
          });
        }),
      (err: unknown) => err === boom,
    );
    assert.deepEqual(labelIds(project.id), []);
  } finally {
    cleanupProject(project.id);
  }
});

test('the return value passes through', () => {
  assert.equal(
    transaction(() => 42),
    42,
  );
  assert.equal(
    transaction(() => transaction(() => 'nested')),
    'nested',
  );
});
