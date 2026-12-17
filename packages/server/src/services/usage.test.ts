import { test } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { insert } from '../db.js';
import { nowIso } from '../util.js';
import { getUsage, getProjectUsage } from './usage.js';
import { makeOwner, makeProject, makeTask, makeRepo, makeRun as makeRunRow, cleanupProject } from '../test/fixtures.js';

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

// ---------- getUsage ----------

test('getUsage sums recorded claude spend from runs and chat sessions', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const task = makeTask(project.id, { title: 'Task', status: 'backlog', position: 0 });
  const repo = makeRepo(project.id);
  try {
    makeRun(task.id, project.id, repo.id, 0.25, nowIso());
    makeRun(task.id, project.id, repo.id, 0.5, nowIso());
    makeChat(project.id, 0.1, nowIso());

    const usage = await getUsage();
    assert.equal(Number(usage.total.cost_usd.toFixed(2)), 0.85);
    assert.equal(usage.total.runs, 2);
    assert.equal(usage.total.chats, 1);
  } finally {
    cleanupProject(project.id);
  }
});

test('getUsage scopes the today bucket to activity since local midnight', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const task = makeTask(project.id, { title: 'Task', status: 'backlog', position: 0 });
  const repo = makeRepo(project.id);
  try {
    makeRun(task.id, project.id, repo.id, 1, nowIso());
    makeRun(task.id, project.id, repo.id, 4, isoDaysAgo(3));
    makeChat(project.id, 2, nowIso());
    makeChat(project.id, 8, isoDaysAgo(3));

    const usage = await getUsage();
    assert.equal(usage.today.cost_usd, 3);
    assert.equal(usage.today.runs, 1);
    assert.equal(usage.today.chats, 1);
    assert.equal(usage.total.cost_usd, 15);
  } finally {
    cleanupProject(project.id);
  }
});

test('getUsage counts runs that are still working as active', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const task = makeTask(project.id, { title: 'Task', status: 'backlog', position: 0 });
  const repo = makeRepo(project.id);
  try {
    makeRun(task.id, project.id, repo.id, 0, nowIso(), 'running');
    makeRun(task.id, project.id, repo.id, 0, nowIso(), 'waiting');
    makeRun(task.id, project.id, repo.id, 0, nowIso(), 'done');

    const usage = await getUsage();
    assert.equal(usage.active_runs, 2);
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- getProjectUsage ----------

test('getProjectUsage buckets each project into today, 7 days, 30 days, and all time', () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const name = `Spender ${crypto.randomUUID()}`;
  const project = makeProject({ owner: owner.id, name });
  const task = makeTask(project.id, { title: 'Task', status: 'backlog', position: 0 });
  const repo = makeRepo(project.id);
  try {
    makeRun(task.id, project.id, repo.id, 1, nowIso()); // today, week, month, total
    makeRun(task.id, project.id, repo.id, 2, isoDaysAgo(3)); // week, month, total
    makeRun(task.id, project.id, repo.id, 4, isoDaysAgo(15)); // month, total
    makeRun(task.id, project.id, repo.id, 8, isoDaysAgo(45)); // total only
    makeChat(project.id, 0.5, nowIso()); // today, week, month, total

    const { since_7d, since_30d, projects } = getProjectUsage();
    assert.ok(new Date(since_7d) < new Date());
    assert.ok(new Date(since_30d) < new Date(since_7d));

    const row = projects.find(p => p.project_id === project.id);
    assert.ok(row, 'the spending project appears in the table');
    assert.equal(row.project_name, name);
    assert.equal(Number(row.today_usd.toFixed(2)), 1.5);
    assert.equal(Number(row.week_usd.toFixed(2)), 3.5);
    assert.equal(Number(row.month_usd.toFixed(2)), 7.5);
    assert.equal(Number(row.total_usd.toFixed(2)), 15.5);
    assert.equal(row.runs_total, 4);
  } finally {
    cleanupProject(project.id);
  }
});

test('getProjectUsage still lists a project that has never spent anything', () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  try {
    const { projects } = getProjectUsage();
    const row = projects.find(p => p.project_id === project.id);
    assert.ok(row, 'a project with zero runs and zero chats still appears');
    assert.equal(row.today_usd, 0);
    assert.equal(row.week_usd, 0);
    assert.equal(row.month_usd, 0);
    assert.equal(row.total_usd, 0);
    assert.equal(row.runs_total, 0);
  } finally {
    cleanupProject(project.id);
  }
});

test('getProjectUsage orders projects by total spend, highest first', () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const big = makeProject({ owner: owner.id, name: `Big spender ${crypto.randomUUID()}` });
  const small = makeProject({ owner: owner.id, name: `Small spender ${crypto.randomUUID()}` });
  const bigTask = makeTask(big.id, { title: 'Task', status: 'backlog', position: 0 });
  const bigRepo = makeRepo(big.id);
  const smallTask = makeTask(small.id, { title: 'Task', status: 'backlog', position: 0 });
  const smallRepo = makeRepo(small.id);
  try {
    makeRun(bigTask.id, big.id, bigRepo.id, 10, nowIso());
    makeRun(smallTask.id, small.id, smallRepo.id, 1, nowIso());

    const { projects } = getProjectUsage();
    const bigIndex = projects.findIndex(p => p.project_id === big.id);
    const smallIndex = projects.findIndex(p => p.project_id === small.id);
    assert.ok(bigIndex >= 0 && smallIndex >= 0);
    assert.ok(bigIndex < smallIndex, 'the higher-spending project sorts first');
  } finally {
    cleanupProject(big.id);
    cleanupProject(small.id);
  }
});
