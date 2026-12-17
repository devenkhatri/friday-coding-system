import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { insert, one, run } from '../db.js';
import { nowIso } from '../util.js';
import { systemRouter } from './system.js';
import {
  makeOwner,
  makeProject,
  makeTask,
  makeRepo,
  makeRun as makeRunRow,
  makeUser,
  cleanupProject,
  withApp,
} from '../test/fixtures.js';
import type { DoctorReport } from '@friday/shared';

// doctor.ts shells out to git, node, the Claude CLI, gh, the e2e flow helper and
// adb - not something a route test should pay for on every run. These tests are
// about the route (cache vs. refresh, admin-only), not the checks themselves.
const doctorMock = vi.hoisted(() => {
  const report: DoctorReport = {
    ok: true,
    checks: [{ id: 'node', label: 'Node.js', group: 'agents', required: true, ok: true, detail: 'v22.0.0', hint: '' }],
    checked_at: '2026-01-01T00:00:00.000Z',
  };
  return { report };
});
vi.mock('../services/doctor.js', () => ({
  getCachedDoctor: () => doctorMock.report,
  refreshDoctor: () => {
    doctorMock.report = { ...doctorMock.report, checked_at: '2026-01-01T00:10:00.000Z' };
    return doctorMock.report;
  },
}));

// ---------- fixtures ----------

function makeRun(
  taskId: number,
  projectId: number,
  repoId: number,
  cost: number,
  startedAt: string,
  status = 'done',
): number {
  return makeRunRow(taskId, projectId, repoId, { cost, startedAt, status }).id;
}

function makeChat(projectId: number, cost: number, updatedAt: string): number {
  return insert('chat_sessions', {
    project_id: projectId,
    name: 'Chat',
    model: 'sonnet',
    permission_mode: 'default',
    claude_session_id: null,
    status: 'idle',
    cost_usd: cost,
    created_by: null,
    created_at: updatedAt,
    updated_at: updatedAt,
  });
}

function isoDaysAgo(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString();
}

// ---------- GET /usage ----------

test('usage sums recorded claude spend from runs and chat sessions', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const task = makeTask(project.id, { title: 'Task', status: 'backlog', position: 0 });
  const repo = makeRepo(project.id);
  try {
    makeRun(task.id, project.id, repo.id, 0.25, nowIso());
    makeRun(task.id, project.id, repo.id, 0.5, nowIso());
    makeChat(project.id, 0.1, nowIso());

    await withApp(owner.id, systemRouter, async base => {
      const usage = await (await fetch(`${base}/api/usage`)).json();
      assert.equal(Number(usage.total.cost_usd.toFixed(2)), 0.85);
      assert.equal(usage.total.runs, 2);
      assert.equal(usage.total.chats, 1);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('usage scopes the today bucket to activity since local midnight', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const task = makeTask(project.id, { title: 'Task', status: 'backlog', position: 0 });
  const repo = makeRepo(project.id);
  try {
    makeRun(task.id, project.id, repo.id, 1, nowIso());
    makeRun(task.id, project.id, repo.id, 4, isoDaysAgo(3));
    makeChat(project.id, 2, nowIso());
    makeChat(project.id, 8, isoDaysAgo(3));

    await withApp(owner.id, systemRouter, async base => {
      const usage = await (await fetch(`${base}/api/usage`)).json();
      assert.equal(usage.today.cost_usd, 3);
      assert.equal(usage.today.runs, 1);
      assert.equal(usage.today.chats, 1);
      assert.equal(usage.total.cost_usd, 15);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('usage counts runs that are still working as active', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const task = makeTask(project.id, { title: 'Task', status: 'backlog', position: 0 });
  const repo = makeRepo(project.id);
  try {
    makeRun(task.id, project.id, repo.id, 0, nowIso(), 'running');
    makeRun(task.id, project.id, repo.id, 0, nowIso(), 'waiting');
    makeRun(task.id, project.id, repo.id, 0, nowIso(), 'done');

    await withApp(owner.id, systemRouter, async base => {
      const usage = await (await fetch(`${base}/api/usage`)).json();
      assert.equal(usage.active_runs, 2);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('usage is admin-only', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const member = makeUser({ role: 'member', name: 'Member' });
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(member.id, systemRouter, async base => {
      const res = await fetch(`${base}/api/usage`);
      assert.equal(res.status, 403);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- GET /usage/projects ----------

test('usage/projects returns the per-project spend table for an admin', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const task = makeTask(project.id, { title: 'Task', status: 'backlog', position: 0 });
  const repo = makeRepo(project.id);
  try {
    makeRun(task.id, project.id, repo.id, 1, nowIso());

    await withApp(owner.id, systemRouter, async base => {
      const res = await fetch(`${base}/api/usage/projects`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(typeof body.since_7d === 'string');
      assert.ok(typeof body.since_30d === 'string');
      const row = body.projects.find((p: { project_id: number }) => p.project_id === project.id);
      assert.ok(row);
      assert.equal(Number(row.total_usd.toFixed(2)), 1);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('usage/projects is admin-only', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const member = makeUser({ role: 'member', name: 'Member' });
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(member.id, systemRouter, async base => {
      const res = await fetch(`${base}/api/usage/projects`);
      assert.equal(res.status, 403);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- GET/PUT /settings ----------

test('settings round-trips the GitHub OAuth App id and secret, masking the secret', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  await withApp(owner.id, systemRouter, async base => {
    const put = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ github_client_id: 'abc123', github_client_secret: 'shh-secret' }),
    });
    assert.equal(put.status, 200);

    const settings = await (await fetch(`${base}/api/settings`)).json();
    assert.equal(settings.github_client_id, 'abc123');
    assert.equal(settings.github_client_secret, '********');
  });
});

test('settings leaves the GitHub secret untouched when the masked placeholder is sent back', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  await withApp(owner.id, systemRouter, async base => {
    await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ github_client_id: 'abc123', github_client_secret: 'shh-secret' }),
    });
    await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ github_client_id: 'abc123', github_client_secret: '********' }),
    });

    const settings = await (await fetch(`${base}/api/settings`)).json();
    assert.equal(settings.github_client_secret, '********');
  });
});

test('settings is admin-only', async () => {
  const member = makeUser({ role: 'member', name: 'Member' });
  await withApp(member.id, systemRouter, async base => {
    const get = await fetch(`${base}/api/settings`);
    assert.equal(get.status, 403);
    const put = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ github_client_id: 'nope' }),
    });
    assert.equal(put.status, 403);
  });
});

// ---------- GET /doctor, POST /doctor/refresh ----------

test('doctor serves the cached report, with when it was last checked', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  await withApp(owner.id, systemRouter, async base => {
    const res = await fetch(`${base}/api/doctor`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.checked_at, '2026-01-01T00:00:00.000Z');
    assert.equal(body.ok, true);
    assert.equal(body.checks[0].id, 'node');
  });
});

test('doctor refresh recomputes the report and is admin-only', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const member = makeUser({ role: 'member', name: 'Member' });

  await withApp(member.id, systemRouter, async base => {
    const res = await fetch(`${base}/api/doctor/refresh`, { method: 'POST' });
    assert.equal(res.status, 403);
  });

  await withApp(owner.id, systemRouter, async base => {
    const res = await fetch(`${base}/api/doctor/refresh`, { method: 'POST' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.checked_at, '2026-01-01T00:10:00.000Z');
  });
});

// ---------- PUT /users/:id/role, DELETE /users/:id ----------
//
// The users table accumulates rows across every test in this file (each test
// makes its own owners/admins/members and never truncates the table), so the two
// "last remaining owner" cases below demote any owner left over from an earlier
// test before asserting on ownerCount() - otherwise whether they pass would depend
// on run order rather than on the rule under test.

function isolateAsSoleOwner(ownerId: number): void {
  run("UPDATE users SET role = 'admin' WHERE role = 'owner' AND id != ?", ownerId);
}

test('users/:id/role is admin-only', async () => {
  const member = makeUser({ role: 'member', name: 'Member' });
  const target = makeUser({ role: 'member', name: 'Target' });
  await withApp(member.id, systemRouter, async base => {
    const res = await fetch(`${base}/api/users/${target.id}/role`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    });
    assert.equal(res.status, 403);
  });
});

test('an admin cannot promote another user to owner', async () => {
  const admin = makeUser({ role: 'admin', name: 'Admin' });
  const member = makeUser({ role: 'member', name: 'Member' });
  await withApp(admin.id, systemRouter, async base => {
    const res = await fetch(`${base}/api/users/${member.id}/role`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'owner' }),
    });
    assert.equal(res.status, 403);
  });
});

test('the last remaining owner cannot demote themselves', async () => {
  const owner = makeOwner({ name: 'Sole Owner' });
  isolateAsSoleOwner(owner.id);
  await withApp(owner.id, systemRouter, async base => {
    const res = await fetch(`${base}/api/users/${owner.id}/role`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    });
    assert.equal(res.status, 400);
  });
});

test('a user cannot change their own role', async () => {
  const admin = makeUser({ role: 'admin', name: 'Admin' });
  await withApp(admin.id, systemRouter, async base => {
    const res = await fetch(`${base}/api/users/${admin.id}/role`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'member' }),
    });
    assert.equal(res.status, 400);
  });
});

test('an owner can demote a second owner, and the response carries the new role', async () => {
  const owner = makeOwner({ name: 'Owner One' });
  const secondOwner = makeOwner({ name: 'Owner Two' });
  await withApp(owner.id, systemRouter, async base => {
    const res = await fetch(`${base}/api/users/${secondOwner.id}/role`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.role, 'admin');
    assert.equal(one<{ role: string }>('SELECT role FROM users WHERE id = ?', secondOwner.id)?.role, 'admin');
  });
});

test('users/:id delete is admin-only', async () => {
  const member = makeUser({ role: 'member', name: 'Member' });
  const target = makeUser({ role: 'member', name: 'Target' });
  await withApp(member.id, systemRouter, async base => {
    const res = await fetch(`${base}/api/users/${target.id}`, { method: 'DELETE' });
    assert.equal(res.status, 403);
  });
});

test('deleting the last remaining owner is rejected', async () => {
  const owner = makeOwner({ name: 'Sole Owner' });
  isolateAsSoleOwner(owner.id);
  await withApp(owner.id, systemRouter, async base => {
    const res = await fetch(`${base}/api/users/${owner.id}`, { method: 'DELETE' });
    assert.equal(res.status, 400);
  });
});

test('an admin cannot delete an owner', async () => {
  const admin = makeUser({ role: 'admin', name: 'Admin' });
  const owner = makeOwner({ name: 'Owner One' });
  makeOwner({ name: 'Owner Two' }); // a second owner, so this is not shadowed by the last-owner rule
  await withApp(admin.id, systemRouter, async base => {
    const res = await fetch(`${base}/api/users/${owner.id}`, { method: 'DELETE' });
    assert.equal(res.status, 403);
  });
});

test('an owner can delete a member, and the users list drops them', async () => {
  const owner = makeOwner({ name: 'Owner' });
  const member = makeUser({ role: 'member', name: 'Member' });
  await withApp(owner.id, systemRouter, async base => {
    const del = await fetch(`${base}/api/users/${member.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    const users = await (await fetch(`${base}/api/users`)).json();
    assert.ok(!users.some((u: { id: number }) => u.id === member.id));
  });
});

// ---------- built-in agents ----------

interface AgentRow {
  key: string;
  choice: { model: string; effort: string };
  defaults: { model: string; effort: string };
}

test('built-in agents list their defaults, take a choice per agent, refuse a bad one, and reset', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const json = { 'Content-Type': 'application/json' };
  try {
    await withApp(owner.id, systemRouter, async base => {
      const listed = (await (await fetch(`${base}/api/builtin-agents`)).json()) as { agents: AgentRow[] };
      const fold = listed.agents.find(a => a.key === 'fold')!;
      assert.deepEqual(fold.choice, fold.defaults);
      assert.deepEqual(listed.agents.find(a => a.key === 'assistant_talk')!.defaults, {
        model: 'haiku',
        effort: 'low',
      });

      const put = await fetch(`${base}/api/builtin-agents`, {
        method: 'PUT',
        headers: json,
        body: JSON.stringify({ choices: { fold: { model: 'opus', effort: 'high' } } }),
      });
      assert.equal(put.status, 200);
      const saved = (await put.json()) as { agents: AgentRow[] };
      assert.deepEqual(saved.agents.find(a => a.key === 'fold')!.choice, { model: 'opus', effort: 'high' });
      // The other agents were not mentioned, so they are still on their defaults.
      const habits = saved.agents.find(a => a.key === 'habits')!;
      assert.deepEqual(habits.choice, habits.defaults);

      const bad = await fetch(`${base}/api/builtin-agents`, {
        method: 'PUT',
        headers: json,
        body: JSON.stringify({ choices: { fold: { model: 'opus', effort: 'ultra' } } }),
      });
      assert.equal(bad.status, 400);
      assert.match(((await bad.json()) as { error: string }).error, /effort must be one of/);

      const reset = await fetch(`${base}/api/builtin-agents/reset`, { method: 'POST' });
      assert.equal(reset.status, 200);
      const after = (await reset.json()) as { agents: AgentRow[] };
      for (const a of after.agents) assert.deepEqual(a.choice, a.defaults, a.key);
    });
  } finally {
    run(`DELETE FROM settings WHERE key IN ('builtin_agents', 'assistant_talk_model', 'assistant_query_model')`);
  }
});

test('built-in agents are admin-only', async () => {
  const member = makeUser({ role: 'member', name: 'Member' });
  await withApp(member.id, systemRouter, async base => {
    assert.equal((await fetch(`${base}/api/builtin-agents`)).status, 403);
    const put = await fetch(`${base}/api/builtin-agents`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ choices: { fold: { model: 'opus', effort: '' } } }),
    });
    assert.equal(put.status, 403);
    assert.equal((await fetch(`${base}/api/builtin-agents/reset`, { method: 'POST' })).status, 403);
  });
});
