import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { insert, many, one } from '../db.js';
import { PROJECTS_DIR } from '../env.js';
import { nowIso } from '../util.js';
import { makeOwner, makeUser, cleanupProject, mockClaude, withApp } from '../test/fixtures.js';

// docs/autopilot-plan.md, Chunk G1: "Develop as a feature" in the New Task dialog.
// The ticket a person drafted is broken down through a plan session Friday opens
// for it; nothing lands on the board until the review dialog's Confirm and develop.
const runClaude = mockClaude();
vi.mock('../services/claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

const { planModeRouter } = await import('./planMode.js');

function makeProjectWithDir(ownerId: number): number {
  const dir = `from-ticket-${crypto.randomUUID()}`;
  fs.mkdirSync(path.join(PROJECTS_DIR, dir), { recursive: true });
  return insert('projects', { name: dir, dir, created_by: ownerId, created_at: nowIso() });
}

const TASKS_MARKER =
  'FRIDAY_PLAN_TASKS {"tasks":[{"title":"Add the queue table","description":"spec","priority":"P1","repo_id":null,"workflow_id":null,"touches":[],"depends_on":[]},{"title":"Drain it","description":"spec","priority":"P2","repo_id":null,"workflow_id":null,"touches":[],"depends_on":[0]}]}';

const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test('a drafted ticket is broken down through a plan session Friday opens, and nothing is created', async () => {
  const owner = makeOwner().id;
  const projectId = makeProjectWithDir(owner);
  try {
    runClaude.mockReturnValue({
      promise: Promise.resolve({ ok: true, resultText: TASKS_MARKER, sessionId: 'claude-1', costUsd: 0.02 }),
      cancel: vi.fn(),
    });
    await withApp(owner, planModeRouter, async base => {
      const res = await fetch(
        `${base}/api/projects/${projectId}/plan/from-ticket`,
        post({ title: 'Add a job queue', description: 'Jobs run in the background and retry.' }),
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(
        body.tasks.map((t: any) => t.title),
        ['Add the queue table', 'Drain it'],
      );
      assert.deepEqual(body.tasks[1].depends_on, [0]);
      assert.ok(body.session_id, 'the session comes back so the feature has a whiteboard to return to');

      const session = one<any>('SELECT name, project_id FROM plan_sessions WHERE id = ?', body.session_id);
      assert.deepEqual({ ...session }, { name: 'Add a job queue', project_id: projectId });
      const files = many<any>('SELECT name, content FROM plan_files WHERE session_id = ?', body.session_id);
      assert.equal(files.length, 1);
      assert.match(files[0].content, /Jobs run in the background/, "the ticket is the session's first plan file");
      assert.equal(
        one<{ c: number }>('SELECT COUNT(*) c FROM tasks WHERE project_id = ?', projectId)!.c,
        0,
        'a breakdown proposes; it never creates',
      );
      const prompt = String(runClaude.mock.calls.at(-1)?.[0]?.prompt ?? '');
      assert.match(prompt, /ticket to develop as a feature/);
      assert.match(prompt, /Jobs run in the background/);
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('a ticket with no title is refused, and a stranger cannot reach the project', async () => {
  const owner = makeOwner().id;
  const projectId = makeProjectWithDir(owner);
  try {
    await withApp(owner, planModeRouter, async base => {
      const res = await fetch(
        `${base}/api/projects/${projectId}/plan/from-ticket`,
        post({ title: '  ', description: 'x' }),
      );
      assert.equal(res.status, 400);
    });
    const stranger = makeUser().id;
    await withApp(stranger, planModeRouter, async base => {
      const res = await fetch(
        `${base}/api/projects/${projectId}/plan/from-ticket`,
        post({ title: 'A', description: 'x' }),
      );
      assert.equal(res.status, 404);
    });
  } finally {
    cleanupProject(projectId);
  }
});
