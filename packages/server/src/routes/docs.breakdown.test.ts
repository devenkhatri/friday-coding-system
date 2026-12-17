import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { insert, one } from '../db.js';
import { PROJECTS_DIR } from '../env.js';
import { nowIso } from '../util.js';
import { makeOwner, makeUser, cleanupProject, withApp } from '../test/fixtures.js';

// The HTTP layer of "Break down into tasks" on a plan document
// (docs/workflow-simplification-plan.md, Phase 4). The turn itself is covered in
// services/planBreakdownFromDoc.test.ts; what matters here is that the route is
// reachable, that it is scoped to the project as well as the document, and that
// it hands back the proposal plus the session it made.
const runClaude = vi.fn();
vi.mock('../services/claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

const { docsRouter } = await import('./docs.js');
const docs = await import('../services/docs.js');

// A plan session runs in the project folder, so the project needs a real one.
function makeProjectWithDir(ownerId: number): number {
  const dir = `docs-breakdown-${crypto.randomUUID()}`;
  fs.mkdirSync(path.join(PROJECTS_DIR, dir), { recursive: true });
  return insert('projects', { name: dir, dir, created_by: ownerId, created_at: nowIso() });
}

const TASKS_MARKER =
  'FRIDAY_PLAN_TASKS {"tasks":[{"title":"Add the queue table","description":"spec","priority":"P1","repo_id":null,"workflow_id":null,"touches":[],"depends_on":[]}]}';

test('a member breaks a plan document down into a proposal, and nothing lands on the board', async () => {
  const owner = makeOwner().id;
  const projectId = makeProjectWithDir(owner);
  try {
    const doc = docs.createNote(projectId, { title: 'Queue plan', content: '# Phase 1', userId: owner, kind: 'plan' });
    const reference = docs.createNote(projectId, { title: 'House style', content: 'x', userId: owner });
    runClaude.mockReturnValue({
      promise: Promise.resolve({ ok: true, resultText: TASKS_MARKER, sessionId: 'claude-1', costUsd: 0.03 }),
      cancel: vi.fn(),
    });

    await withApp(owner, docsRouter, async base => {
      const res = await fetch(`${base}/api/projects/${projectId}/docs/${doc.id}/breakdown`, { method: 'POST' });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(
        body.tasks.map((t: any) => t.title),
        ['Add the queue table'],
      );
      assert.equal(body.cost_usd, 0.03);
      assert.ok(body.session_id, 'the session it made comes back so the client can follow its events');
      assert.equal(
        one<any>('SELECT doc_id FROM plan_sessions WHERE id = ?', body.session_id).doc_id,
        doc.id,
        'the session records which document it came from',
      );
      assert.equal(
        one<{ c: number }>('SELECT COUNT(*) c FROM tasks WHERE project_id = ?', projectId)!.c,
        0,
        'a breakdown proposes; it never creates',
      );
      assert.equal(docs.get(doc.id)!.plan_state, 'not_broken_down');

      // A reference document has no breakdown to offer.
      const wrongKind = await fetch(`${base}/api/projects/${projectId}/docs/${reference.id}/breakdown`, {
        method: 'POST',
      });
      assert.equal(wrongKind.status, 400);
      assert.match((await wrongKind.json()).error, /only a plan document/);
    });

    // Someone outside the project cannot reach it, and neither can a member
    // asking through a project the document does not belong to.
    const stranger = makeUser().id;
    await withApp(stranger, docsRouter, async base => {
      const res = await fetch(`${base}/api/projects/${projectId}/docs/${doc.id}/breakdown`, { method: 'POST' });
      assert.equal(res.status, 404);
    });
    const otherProjectId = makeProjectWithDir(owner);
    try {
      await withApp(owner, docsRouter, async base => {
        const res = await fetch(`${base}/api/projects/${otherProjectId}/docs/${doc.id}/breakdown`, { method: 'POST' });
        assert.equal(res.status, 404);
      });
    } finally {
      cleanupProject(otherProjectId);
    }
  } finally {
    cleanupProject(projectId);
  }
});
