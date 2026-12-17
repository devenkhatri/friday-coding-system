import { test } from 'vitest';
import assert from 'node:assert/strict';
import { run as exec, one } from '../db.js';
import { makeProject, makeTask, makePlanSession, cleanupProject } from '../test/fixtures.js';
import * as docs from './docs.js';

// docs/workflow-simplification-plan.md, Phase 4: the badge a plan row shows is
// derived on every read, so what is worth pinning is that each of the five
// states falls out of the rows alone - nothing here writes a state anywhere.

function makePlanDoc(projectId: number, title = 'Queue plan'): docs.Doc {
  return docs.createNote(projectId, { title, content: '# Phase 1\n- do a thing', userId: null, kind: 'plan' });
}

// updated_at and created_at are ISO strings compared as strings, so a test that
// wants "edited after the umbrella was made" has to say so explicitly rather
// than rely on two writes landing in different milliseconds.
function touchDoc(docId: number, at: string): void {
  exec('UPDATE docs SET updated_at = ? WHERE id = ?', at, docId);
}

test('a reference document never claims a plan state, whatever else is around it', () => {
  const project = makeProject();
  try {
    const doc = docs.createNote(project.id, { title: 'House style', content: 'x', userId: null });
    assert.equal(doc.kind, 'reference');
    assert.equal(doc.plan_state, 'not_broken_down');
    assert.equal(doc.umbrella, null);
    assert.equal(doc.breaking_session_id, null);
  } finally {
    cleanupProject(project.id);
  }
});

test('a plan with no umbrella and nothing running is not broken down', () => {
  const project = makeProject();
  try {
    const doc = makePlanDoc(project.id);
    assert.equal(docs.get(doc.id)!.plan_state, 'not_broken_down');
  } finally {
    cleanupProject(project.id);
  }
});

test('a running plan session started from the document makes it breaking down, and names the session', () => {
  const project = makeProject();
  try {
    const doc = makePlanDoc(project.id);
    const session = makePlanSession(project.id, { status: 'running' });
    // A session that names no document leaves the row alone: the link is the
    // doc_id column, not the session's name.
    assert.equal(docs.get(doc.id)!.plan_state, 'not_broken_down');
    exec('UPDATE plan_sessions SET doc_id = ? WHERE id = ?', doc.id, session.id);
    const breaking = docs.get(doc.id)!;
    assert.equal(breaking.plan_state, 'breaking_down');
    assert.equal(breaking.breaking_session_id, session.id);
    // Once the turn is over the row goes back to what its tasks say.
    exec(`UPDATE plan_sessions SET status = 'idle' WHERE id = ?`, session.id);
    assert.equal(docs.get(doc.id)!.plan_state, 'not_broken_down');
  } finally {
    cleanupProject(project.id);
  }
});

test('an umbrella makes the plan converted, with the child counts the row shows', () => {
  const project = makeProject();
  try {
    const doc = makePlanDoc(project.id);
    const umbrella = makeTask(project.id, { title: 'Queue plan', status: 'ready' });
    makeTask(project.id, { title: 'One', parentId: umbrella.id, status: 'done' });
    makeTask(project.id, { title: 'Two', parentId: umbrella.id, status: 'ready' });
    docs.setUmbrella(doc.id, umbrella.id);
    // The document was written before its umbrella, which is the normal order.
    touchDoc(doc.id, '2020-01-01T00:00:00.000Z');
    const converted = docs.get(doc.id)!;
    assert.equal(converted.plan_state, 'converted');
    assert.equal(converted.umbrella_task_id, umbrella.id);
    assert.equal(converted.umbrella!.id, umbrella.id);
    assert.equal(converted.umbrella!.title, 'Queue plan');
    assert.equal(converted.umbrella!.children_total, 2);
    assert.equal(converted.umbrella!.children_done, 1);
    assert.ok(converted.umbrella!.task_number > 0);
  } finally {
    cleanupProject(project.id);
  }
});

test('every child done makes the plan done, through the umbrella status the triggers derive', () => {
  const project = makeProject();
  try {
    const doc = makePlanDoc(project.id);
    const umbrella = makeTask(project.id, { title: 'Queue plan', status: 'ready' });
    const child = makeTask(project.id, { title: 'One', parentId: umbrella.id, status: 'ready' });
    docs.setUmbrella(doc.id, umbrella.id);
    touchDoc(doc.id, '2020-01-01T00:00:00.000Z');
    assert.equal(docs.get(doc.id)!.plan_state, 'converted');
    exec(`UPDATE tasks SET status = 'done' WHERE id = ?`, child.id);
    assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', umbrella.id).status, 'done');
    const done = docs.get(doc.id)!;
    assert.equal(done.plan_state, 'done');
    assert.equal(done.umbrella!.children_done, 1);
  } finally {
    cleanupProject(project.id);
  }
});

test('a document edited after its umbrella was created reads as changed until the umbrella is done', () => {
  const project = makeProject();
  try {
    const doc = makePlanDoc(project.id);
    const umbrella = makeTask(project.id, { title: 'Queue plan', status: 'ready' });
    const child = makeTask(project.id, { title: 'One', parentId: umbrella.id, status: 'ready' });
    docs.setUmbrella(doc.id, umbrella.id);
    touchDoc(doc.id, '2020-01-01T00:00:00.000Z');
    assert.equal(docs.get(doc.id)!.plan_state, 'converted');

    // Replacing the file is what re-uploading a converted plan does.
    docs.update(doc.id, { content: '# Phase 1\n- do a thing\n- and one more' }, null);
    touchDoc(doc.id, '2999-01-01T00:00:00.000Z');
    assert.equal(docs.get(doc.id)!.plan_state, 'changed');

    // Done wins: an edit to a plan whose every ticket has landed is not work waiting.
    exec(`UPDATE tasks SET status = 'done' WHERE id = ?`, child.id);
    assert.equal(docs.get(doc.id)!.plan_state, 'done');
  } finally {
    cleanupProject(project.id);
  }
});

test('deleting the umbrella leaves the document, unconverted rather than pointing at nothing', () => {
  const project = makeProject();
  try {
    const doc = makePlanDoc(project.id);
    const umbrella = makeTask(project.id, { title: 'Queue plan', status: 'ready' });
    docs.setUmbrella(doc.id, umbrella.id);
    assert.equal(docs.get(doc.id)!.umbrella_task_id, umbrella.id);
    exec('DELETE FROM tasks WHERE id = ?', umbrella.id);
    const after = docs.get(doc.id)!;
    assert.equal(after.umbrella_task_id, null, 'ON DELETE SET NULL clears the link');
    assert.equal(after.plan_state, 'not_broken_down');
  } finally {
    cleanupProject(project.id);
  }
});
