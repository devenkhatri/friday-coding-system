import { describe, it, expect, beforeEach, vi } from 'vitest';
import { insert, run } from '../db.js';
import { nowIso } from '../util.js';
import {
  joinProject,
  makeProject,
  makeQuestion,
  makeRepo,
  makeRun,
  makeTask,
  makeUser,
  makeOwner,
} from '../test/fixtures.js';
import { getDashboard } from './dashboard.js';

// The doctor shells out to every CLI it checks for, which a unit test must never do.
// getDashboard only reads the cache, so stubbing the cache is the whole surface.
vi.mock('./doctor.js', () => ({
  getCachedDoctor: () => ({
    ok: false,
    checked_at: '2026-09-05T09:00:00.000Z',
    checks: [
      {
        id: 'claude',
        label: 'Claude CLI',
        group: 'agents',
        required: true,
        ok: false,
        detail: 'not found',
        hint: 'install it',
      },
      { id: 'gh', label: 'GitHub CLI', group: 'github', required: false, ok: true, detail: 'found', hint: '' },
    ],
  }),
}));

// getDashboard() answers as one person, so every test here is really the same
// question twice: does the payload hold what this person's projects contain, and
// does it hold nothing at all from a project they are not a member of.

beforeEach(() => {
  for (const t of [
    'incidents',
    'task_activity',
    'decisions',
    'questions',
    'runs',
    'tasks',
    'task_drafts',
    'repos',
    'project_members',
    'projects',
  ])
    run(`DELETE FROM ${t}`);
});

// Task #122: a decisions row for a question, as services/runner/autopilot.ts
// writes it - 'pending' while the counter agent is deciding, 'park' once it
// declined and left the question with the person.
function decision(projectId: number, taskId: number, runId: number, questionId: number, verdict: string): void {
  insert('decisions', {
    project_id: projectId,
    task_id: taskId,
    run_id: runId,
    question_id: questionId,
    stage_id: 'plan',
    kind: 'gate',
    verdict,
    answer: null,
    reasoning: verdict === 'park' ? 'The ticket leaves it open.' : '',
    cost_usd: 0,
    created_at: nowIso(),
    decided_at: verdict === 'pending' ? null : nowIso(),
  });
}

function activity(taskId: number, type: string, userId: number | null = null, createdAt = nowIso()): number {
  return insert('task_activity', {
    task_id: taskId,
    user_id: userId,
    type,
    data: JSON.stringify({ to: 'done' }),
    created_at: createdAt,
  });
}

function draft(projectId: number, status: 'running' | 'ready' | 'error'): number {
  const now = nowIso();
  return insert('task_drafts', {
    project_id: projectId,
    status,
    from_scratch: 1,
    input: JSON.stringify({ title: 'A ticket' }),
    draft: null,
    error: null,
    cost_usd: 0,
    created_by: null,
    attachment_bucket: null,
    created_at: now,
    updated_at: now,
  });
}

function incident(projectId: number, taskId: number, runId: number, resolvedAt: string | null): number {
  return insert('incidents', {
    project_id: projectId,
    task_id: taskId,
    run_id: runId,
    stage_id: 'build',
    workflow_name: 'Feature',
    kind: 'stage_failed',
    attempt: 1,
    symptom: 'it broke',
    fingerprint: 'abc',
    resolved_at: resolvedAt,
    created_at: nowIso(),
  });
}

/** A member with one project, plus a repo to hang runs off. */
function scene(opts: { prefix?: string | null } = {}) {
  const user = makeUser({ role: 'member' });
  const project = makeProject({ name: 'Alpha', prefix: opts.prefix ?? 'ALP' });
  joinProject(project.id, user.id);
  const repo = makeRepo(project.id);
  return { user, project, repo };
}

describe('getDashboard - projects', () => {
  it('keeps the counts, members and last activity the page always had', () => {
    const { user, project } = scene();
    const t1 = makeTask(project.id, { status: 'done' });
    makeTask(project.id, { status: 'ready' });
    makeTask(project.id, { status: 'ready' });
    activity(t1.id, 'status', user.id, '2020-01-02T03:04:05.000Z');

    const [p] = getDashboard(user).projects;
    expect(p.id).toBe(project.id);
    expect(p.name).toBe('Alpha');
    expect(p.counts).toEqual({ done: 1, ready: 2 });
    expect(p.members.map(m => m.id)).toEqual([user.id]);
    expect(p.last_activity).toBe('2020-01-02T03:04:05.000Z');
  });

  it('falls back to the project created_at when nothing has happened yet', () => {
    const { user, project } = scene();
    const [p] = getDashboard(user).projects;
    expect(p.last_activity).toBeTruthy();
    expect(p.id).toBe(project.id);
  });

  it('counts running and waiting runs together, and failed runs of unfinished tasks', () => {
    const { user, project, repo } = scene();
    const a = makeTask(project.id, { status: 'in_progress' });
    const b = makeTask(project.id, { status: 'waiting' });
    const c = makeTask(project.id, { status: 'ready' });
    const doneTask = makeTask(project.id, { status: 'done' });
    makeRun(a.id, project.id, repo.id, { status: 'running' });
    makeRun(b.id, project.id, repo.id, { status: 'waiting' });
    makeRun(c.id, project.id, repo.id, { status: 'failed', error: 'boom' });
    makeRun(c.id, project.id, repo.id, { status: 'done' });
    // A failure on a task that has since reached 'done' is water under the bridge.
    makeRun(doneTask.id, project.id, repo.id, { status: 'failed', error: 'old news' });

    const [p] = getDashboard(user).projects;
    expect(p.running).toBe(2);
    expect(p.failed).toBe(1);
  });

  it('counts an open PR only for a task in review whose run pushed one', () => {
    const { user, project, repo } = scene();
    const withPr = makeTask(project.id, { status: 'review' });
    const withoutPr = makeTask(project.id, { status: 'review' });
    const merged = makeTask(project.id, { status: 'done' });
    makeRun(withPr.id, project.id, repo.id, { status: 'done', prUrl: 'https://github.com/x/y/pull/1' });
    makeRun(withoutPr.id, project.id, repo.id, { status: 'done', prUrl: null });
    makeRun(merged.id, project.id, repo.id, { status: 'done', prUrl: 'https://github.com/x/y/pull/2' });

    expect(getDashboard(user).projects[0].open_prs).toBe(1);
  });

  it('counts a draft still being written but not one that is ready or errored', () => {
    const { user, project } = scene();
    draft(project.id, 'running');
    draft(project.id, 'running');
    draft(project.id, 'ready');
    draft(project.id, 'error');

    expect(getDashboard(user).projects[0].drafting).toBe(2);
  });

  it('reports no drafting when every draft has been resolved', () => {
    const { user, project } = scene();
    draft(project.id, 'ready');
    draft(project.id, 'error');

    expect(getDashboard(user).projects[0].drafting).toBe(0);
  });
});

describe('getDashboard - waiting', () => {
  it('carries the task number, project and parsed options', () => {
    const { user, project, repo } = scene();
    makeTask(project.id);
    const task = makeTask(project.id);
    const runRow = makeRun(task.id, project.id, repo.id, { status: 'waiting' });
    makeQuestion(task.id, runRow.id, { question: 'Ship it?', options: ['Yes', 'No'] });

    const [q] = getDashboard(user).waiting;
    expect(q.question).toBe('Ship it?');
    expect(q.options).toEqual(['Yes', 'No']);
    expect(q.task_number).toBe(2);
    expect(q.project_name).toBe('Alpha');
    expect(q.project_prefix).toBe('ALP');
  });

  it('leaves out a question that has been answered', () => {
    const { user, project, repo } = scene();
    const task = makeTask(project.id);
    const runRow = makeRun(task.id, project.id, repo.id);
    makeQuestion(task.id, runRow.id, { answer: 'Yes' });
    expect(getDashboard(user).waiting).toEqual([]);
  });

  // Needs You holds only what stops until a person acts. A question the
  // counter agent is deciding on Autopilot is Friday's for now; it becomes the
  // person's - and appears here - the moment the agent parks it.
  it('leaves out a question the counter agent is deciding, and shows it once the agent parks it', () => {
    const { user, project, repo } = scene();
    const deciding = makeTask(project.id, { autopilot: true });
    const decidingRun = makeRun(deciding.id, project.id, repo.id, { status: 'waiting' });
    const decidingQ = makeQuestion(deciding.id, decidingRun.id, { question: 'Being decided?' });
    decision(project.id, deciding.id, decidingRun.id, decidingQ.id, 'pending');

    const parked = makeTask(project.id, { autopilot: true });
    const parkedRun = makeRun(parked.id, project.id, repo.id, { status: 'waiting' });
    const parkedQ = makeQuestion(parked.id, parkedRun.id, { question: 'Parked for you?' });
    decision(project.id, parked.id, parkedRun.id, parkedQ.id, 'park');

    expect(getDashboard(user).waiting.map(q => q.question)).toEqual(['Parked for you?']);
  });

  // Task #120: cancelling a run (runner/lifecycle.ts abortRun) leaves its open
  // gate with answer NULL, and this list selects on that alone. A question whose
  // run is over - canceled, or superseded by a later run on the same task - is
  // nothing a person can still act on.
  it('leaves out a question whose run was canceled before anyone answered it', () => {
    const { user, project, repo } = scene();
    const task = makeTask(project.id, { status: 'ready' });
    const canceled = makeRun(task.id, project.id, repo.id, { status: 'canceled', finishedAt: nowIso() });
    makeQuestion(task.id, canceled.id, { question: 'Review the "Plan" stage output.' });
    expect(getDashboard(user).waiting).toEqual([]);
  });

  // docs/task-chat-plan.md, decision 12: a stage a person stopped waits on that
  // person just as an open question does, so the tile is told about it too.
  it('lists a stopped stage beside the open questions', () => {
    const { user, project, repo } = scene();
    const task = makeTask(project.id, { title: 'Add the thing', status: 'waiting' });
    const stoppedRun = makeRun(task.id, project.id, repo.id, {
      status: 'waiting',
      stageIndex: 1,
      stages: [
        { id: 'plan', title: 'Plan', status: 'done', summary: '', session_id: 's1', attempts: 0, model: 'sonnet' },
        {
          id: 'implement',
          title: 'Implement',
          status: 'stopped',
          summary: '',
          session_id: 's2',
          attempts: 0,
          model: 'sonnet',
        },
      ],
    });
    // A run of the same shape with nothing stopped must not show up.
    const other = makeTask(project.id, { status: 'waiting' });
    makeRun(other.id, project.id, repo.id, {
      status: 'waiting',
      stages: [
        { id: 'plan', title: 'Plan', status: 'running', summary: '', session_id: null, attempts: 0, model: 'sonnet' },
      ],
    });

    expect(getDashboard(user).stopped_stages).toEqual([
      {
        // One row per run, which is what the dashboard keys its cards by.
        run_id: stoppedRun.id,
        task_id: task.id,
        task_number: expect.any(Number) as number,
        task_title: 'Add the thing',
        project_id: project.id,
        project_name: 'Alpha',
        project_prefix: 'ALP',
        stage_title: 'Implement',
      },
    ]);
  });

  it('leaves a stopped stage of a project the person cannot see out of the payload', () => {
    const { user } = scene();
    const hidden = makeProject({ name: 'Beta' });
    const hiddenRepo = makeRepo(hidden.id);
    const task = makeTask(hidden.id, { status: 'waiting' });
    makeRun(task.id, hidden.id, hiddenRepo.id, {
      status: 'waiting',
      stages: [
        { id: 'plan', title: 'Plan', status: 'stopped', summary: '', session_id: 's1', attempts: 0, model: 'sonnet' },
      ],
    });
    expect(getDashboard(user).stopped_stages).toEqual([]);
  });

  it("leaves out a canceled run's question once a later run is active on the same task", () => {
    const { user, project, repo } = scene();
    const task = makeTask(project.id, { status: 'running' });
    const first = makeRun(task.id, project.id, repo.id, { status: 'canceled', finishedAt: nowIso() });
    makeQuestion(task.id, first.id, { question: 'Review the "Plan" stage output.' });
    makeRun(task.id, project.id, repo.id, { status: 'running', workflowName: 'Dynamic' });
    expect(getDashboard(user).waiting).toEqual([]);
  });
});

describe('getDashboard - running', () => {
  it('reports the current stage, its index of the total, and the cost so far', () => {
    const { user, project, repo } = scene();
    const task = makeTask(project.id, { title: 'Build it', status: 'in_progress' });
    const runRow = makeRun(task.id, project.id, repo.id, {
      status: 'running',
      workflowName: 'Feature',
      stageIndex: 1,
      stages: [
        { id: 'plan', title: 'Plan' },
        { id: 'build', title: 'Build' },
        { id: 'check', title: 'Check' },
      ],
      cost: 1.25,
      startedAt: '2026-09-05T10:00:00.000Z',
    });

    const [r] = getDashboard(user).running;
    expect(r).toMatchObject({
      id: runRow.id,
      task_id: task.id,
      task_number: 1,
      task_title: 'Build it',
      project_id: project.id,
      project_name: 'Alpha',
      project_prefix: 'ALP',
      workflow_name: 'Feature',
      stage_id: 'build',
      stage_index: 1,
      stage_count: 3,
      status: 'running',
      started_at: '2026-09-05T10:00:00.000Z',
      cost_usd: 1.25,
    });
  });

  it('includes a waiting run and excludes a finished one', () => {
    const { user, project, repo } = scene();
    const task = makeTask(project.id);
    makeRun(task.id, project.id, repo.id, { status: 'waiting' });
    makeRun(task.id, project.id, repo.id, { status: 'done' });
    makeRun(task.id, project.id, repo.id, { status: 'failed' });
    makeRun(task.id, project.id, repo.id, { status: 'canceled' });

    const running = getDashboard(user).running;
    expect(running).toHaveLength(1);
    expect(running[0].status).toBe('waiting');
  });

  it('leaves stage_id empty when the stage array does not reach stage_index', () => {
    const { user, project, repo } = scene();
    const task = makeTask(project.id);
    makeRun(task.id, project.id, repo.id, { status: 'running', stageIndex: 4, stages: [{ id: 'plan' }] });
    expect(getDashboard(user).running[0].stage_id).toBe('');
  });

  it('caps the list at 20', () => {
    const { user, project, repo } = scene();
    for (let i = 0; i < 25; i++) {
      const task = makeTask(project.id);
      makeRun(task.id, project.id, repo.id, { status: 'running' });
    }
    expect(getDashboard(user).running).toHaveLength(20);
    expect(getDashboard(user).stats.running).toBe(25);
  });
});

describe('getDashboard - review', () => {
  it('carries the PR url and the moment the task entered review', () => {
    const { user, project, repo } = scene();
    const task = makeTask(project.id, { title: 'Ship it', status: 'review' });
    makeRun(task.id, project.id, repo.id, {
      status: 'done',
      prUrl: 'https://github.com/x/y/pull/7',
      finishedAt: '2026-09-04T12:00:00.000Z',
    });

    const [r] = getDashboard(user).review;
    expect(r).toMatchObject({
      task_id: task.id,
      task_number: 1,
      task_title: 'Ship it',
      project_id: project.id,
      project_prefix: 'ALP',
      pr_url: 'https://github.com/x/y/pull/7',
      since: '2026-09-04T12:00:00.000Z',
    });
  });

  it('falls back to the task timestamps when no run has finished', () => {
    const { user, project } = scene();
    makeTask(project.id, { status: 'review', createdAt: '2026-01-01T00:00:00.000Z' });
    expect(getDashboard(user).review[0].since).toBe('2026-01-01T00:00:00.000Z');

    run(`UPDATE tasks SET updated_at = '2026-02-02T00:00:00.000Z'`);
    expect(getDashboard(user).review[0].since).toBe('2026-02-02T00:00:00.000Z');
  });

  it('holds only tasks in review, and caps the list at 20', () => {
    const { user, project } = scene();
    makeTask(project.id, { status: 'done' });
    for (let i = 0; i < 22; i++) makeTask(project.id, { status: 'review' });
    expect(getDashboard(user).review).toHaveLength(20);
    expect(getDashboard(user).stats.review).toBe(22);
  });
});

describe('getDashboard - failed', () => {
  it('shows the first line of the error, capped, and whether an incident is open', () => {
    const { user, project, repo } = scene();
    const task = makeTask(project.id, { title: 'Broken', status: 'in_progress' });
    const runRow = makeRun(task.id, project.id, repo.id, {
      status: 'failed',
      workflowName: 'Feature',
      error: `stage "build" failed\n${'x'.repeat(500)}`,
      finishedAt: '2026-09-05T09:00:00.000Z',
    });
    incident(project.id, task.id, runRow.id, null);

    const [f] = getDashboard(user).failed;
    expect(f).toMatchObject({
      run_id: runRow.id,
      task_id: task.id,
      task_number: 1,
      task_title: 'Broken',
      project_id: project.id,
      workflow_name: 'Feature',
      error: 'stage "build" failed',
      incident_open: true,
      finished_at: '2026-09-05T09:00:00.000Z',
    });
  });

  it('caps a long single-line error at 200 characters and reads a null error as empty', () => {
    const { user, project, repo } = scene();
    const long = makeTask(project.id, { status: 'ready' });
    makeRun(long.id, project.id, repo.id, { status: 'failed', error: 'y'.repeat(400) });
    const silent = makeTask(project.id, { status: 'ready' });
    makeRun(silent.id, project.id, repo.id, { status: 'failed', error: null });

    const errors = getDashboard(user).failed.map(f => f.error);
    expect(errors).toContain('');
    expect(errors.find(e => e.startsWith('y'))).toHaveLength(200);
  });

  it('reads a resolved incident as closed', () => {
    const { user, project, repo } = scene();
    const task = makeTask(project.id, { status: 'ready' });
    const runRow = makeRun(task.id, project.id, repo.id, { status: 'failed', error: 'boom' });
    incident(project.id, task.id, runRow.id, nowIso());
    expect(getDashboard(user).failed[0].incident_open).toBe(false);
  });

  it('excludes a failed run whose task has since reached done, and caps at 10', () => {
    const { user, project, repo } = scene();
    const doneTask = makeTask(project.id, { status: 'done' });
    makeRun(doneTask.id, project.id, repo.id, { status: 'failed', error: 'old' });
    for (let i = 0; i < 12; i++) {
      const t = makeTask(project.id, { status: 'ready' });
      makeRun(t.id, project.id, repo.id, { status: 'failed', error: 'boom' });
    }
    expect(getDashboard(user).failed).toHaveLength(10);
    expect(getDashboard(user).failed.every(f => f.error === 'boom')).toBe(true);
    expect(getDashboard(user).stats.failed).toBe(12);
  });
});

describe('getDashboard - activity', () => {
  it('carries the actor, the task ref and the project, newest first', () => {
    const { user, project } = scene();
    const task = makeTask(project.id, { title: 'Do it' });
    activity(task.id, 'created', user.id);
    activity(task.id, 'status', null);

    const rows = getDashboard(user).activity;
    expect(rows.map(a => a.type)).toEqual(['status', 'created']);
    expect(rows[1]).toMatchObject({
      task_id: task.id,
      task_number: 1,
      task_title: 'Do it',
      project_id: project.id,
      project_name: 'Alpha',
      project_prefix: 'ALP',
      user_id: user.id,
      user_name: user.name,
      type: 'created',
      data: { to: 'done' },
    });
    // Friday's own entries have no user row, so the LEFT JOIN leaves the name null.
    expect(rows[0].user_name).toBeNull();
  });

  it('caps the list at 25', () => {
    const { user, project } = scene();
    const task = makeTask(project.id);
    for (let i = 0; i < 30; i++) activity(task.id, 'status');
    expect(getDashboard(user).activity).toHaveLength(25);
  });
});

describe('getDashboard - stats', () => {
  it('splits running from waiting and counts tasks done since local midnight', () => {
    const { user, project, repo } = scene();
    const a = makeTask(project.id, { status: 'in_progress' });
    const b = makeTask(project.id, { status: 'waiting' });
    makeRun(a.id, project.id, repo.id, { status: 'running' });
    makeRun(b.id, project.id, repo.id, { status: 'waiting' });
    makeTask(project.id, { status: 'review' });
    // Done today, and done long ago.
    makeTask(project.id, { status: 'done' });
    makeTask(project.id, { status: 'done', createdAt: '2020-01-01T00:00:00.000Z' });

    expect(getDashboard(user).stats).toEqual({
      running: 1,
      waiting: 1,
      review: 1,
      failed: 0,
      done_today: 1,
    });
  });

  // docs/task-chat-plan.md, decision 12: a stopped stage waits on a person, so
  // it counts - including on a run whose own row still reads 'running'.
  it('counts a run carrying a stopped stage as waiting', () => {
    const { user, project, repo } = scene();
    const parked = makeTask(project.id, { status: 'waiting' });
    makeRun(parked.id, project.id, repo.id, { status: 'waiting' });
    const stopped = makeTask(project.id, { status: 'waiting' });
    makeRun(stopped.id, project.id, repo.id, {
      status: 'running',
      stages: [
        { id: 'plan', title: 'Plan', status: 'stopped', summary: '', session_id: 's1', attempts: 0, model: 'sonnet' },
      ],
    });

    expect(getDashboard(user).stats.waiting).toBe(2);
    expect(getDashboard(user).stopped_stages).toHaveLength(1);
  });

  it('is all zeros for a person with no projects', () => {
    const stranger = makeUser({ role: 'member' });
    expect(getDashboard(stranger)).toEqual({
      projects: [],
      waiting: [],
      stopped_stages: [],
      drafts: [],
      running: [],
      review: [],
      failed: [],
      activity: [],
      stats: { running: 0, waiting: 0, review: 0, failed: 0, done_today: 0 },
    });
  });
});

describe('getDashboard - membership', () => {
  it('never shows anything from a project the person is not a member of', () => {
    const { user, project, repo } = scene();
    // A whole second project, fully populated, that this person cannot see.
    const other = makeProject({ name: 'Secret', prefix: 'SEC' });
    const otherRepo = makeRepo(other.id);
    const hidden = makeTask(other.id, { title: 'Hidden work', status: 'review' });
    const hiddenRun = makeRun(hidden.id, other.id, otherRepo.id, {
      status: 'running',
      prUrl: 'https://github.com/x/y/pull/9',
    });
    makeQuestion(hidden.id, hiddenRun.id, { question: 'Secret question?' });
    const hiddenFail = makeTask(other.id, { status: 'ready' });
    const hiddenFailRun = makeRun(hiddenFail.id, other.id, otherRepo.id, { status: 'failed', error: 'secret boom' });
    incident(other.id, hiddenFail.id, hiddenFailRun.id, null);
    activity(hidden.id, 'created');
    makeTask(other.id, { status: 'done' });

    // Something of the person's own, so the payload is not trivially empty.
    const mine = makeTask(project.id, { title: 'My work', status: 'in_progress' });
    makeRun(mine.id, project.id, repo.id, { status: 'running' });
    activity(mine.id, 'created');

    const d = getDashboard(user);
    expect(d.projects.map(p => p.name)).toEqual(['Alpha']);
    expect(d.waiting).toEqual([]);
    expect(d.running.map(r => r.task_title)).toEqual(['My work']);
    expect(d.review).toEqual([]);
    expect(d.failed).toEqual([]);
    expect(d.activity.map(a => a.task_id)).toEqual([mine.id]);
    expect(d.stats).toEqual({ running: 1, waiting: 0, review: 0, failed: 0, done_today: 0 });
  });

  it('shows every project to an instance owner', () => {
    const { project } = scene();
    const other = makeProject({ name: 'Secret' });
    const otherRepo = makeRepo(other.id);
    const hidden = makeTask(other.id, { status: 'in_progress' });
    makeRun(hidden.id, other.id, otherRepo.id, { status: 'running' });

    const owner = makeOwner();
    const d = getDashboard(owner);
    expect(d.projects.map(p => p.id).sort()).toEqual([project.id, other.id].sort());
    expect(d.running).toHaveLength(1);
    expect(d.stats.running).toBe(1);
  });
});

describe('getDashboard - health', () => {
  it('never hands a member the instance health', () => {
    const { user } = scene();
    expect(getDashboard(user).health).toBeUndefined();
  });

  it('gives an instance admin the failing checks and when they were run', () => {
    scene();
    const owner = makeOwner();
    expect(getDashboard(owner).health).toEqual({
      ok: false,
      checked_at: '2026-09-05T09:00:00.000Z',
      problems: [
        {
          id: 'claude',
          label: 'Claude CLI',
          group: 'agents',
          required: true,
          ok: false,
          detail: 'not found',
          hint: 'install it',
        },
      ],
    });
  });

  it('reaches an admin even when there is no project to show', () => {
    const admin = makeUser({ role: 'admin' });
    const d = getDashboard(admin);
    expect(d.projects).toEqual([]);
    expect(d.health?.ok).toBe(false);
  });
});
