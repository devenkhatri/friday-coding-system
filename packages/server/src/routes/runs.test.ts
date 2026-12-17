import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { insert, one, many, run as exec } from '../db.js';
import { nowIso } from '../util.js';
import { runsRouter } from './runs.js';
import {
  makeOwner,
  makeProject,
  makeRepo as makeRepoRow,
  makeTask as makeTaskRow,
  makeRun as makeRunRow,
  makeQuestion,
  cleanupProject,
  withApp,
  mockClaude,
} from '../test/fixtures.js';

// The stage-control routes (stop/skip/resume) restart the run in the
// background once the HTTP response has gone out (stageControl.ts's
// restartAt). Stubbed the same way services/runner/stageControl.test.ts stubs
// them, so that background continuation resolves against a fake agent instead
// of shelling out to a real `claude` process and real git.
const killTree = vi.fn();
const runClaude = mockClaude();
vi.mock('../services/claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: (...args: unknown[]) => killTree(...args),
}));

vi.mock('../services/gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'created',
  branchExists: async () => true,
}));

const finalize = vi.fn(async (_runId: number) => {});
vi.mock('../services/runner/finalize.js', () => ({
  finalize: (...args: unknown[]) => finalize(...(args as [number])),
}));

// ---------- fixtures ----------
// Owners bypass project_members entirely (see auth.projectRole), so a gate
// question needs only the rows on its own chain: project, repo, task, run.

function stageState(id: string, status: string): any {
  return { id, title: id, status, summary: '', session_id: null, attempts: 0, model: 'sonnet' };
}

// A workflow-def stage matching a stageState's id, so interventionOptions (which
// reads titles off the def) has something real to read.
function wfStage(id: string): any {
  return {
    id,
    title: id,
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: [],
    gate: 'auto',
    retry: 1,
    maxTurns: 40,
    timeoutMin: 30,
    prompt: '',
  };
}

function makeRun(
  projectId: number,
  ownerId: number,
  status: string,
  opts: { stageIndex?: number; stages?: any[] } = {},
): { id: number; taskId: number } {
  const repo = makeRepoRow(projectId);
  const task = makeTaskRow(projectId, { status: 'waiting', position: 1000, createdBy: ownerId });
  const stages = opts.stages ?? [];
  const workflowDef = {
    name: 'Feature',
    description: '',
    stages: stages.map((s: any) => wfStage(s.id)),
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
  };
  const run = makeRunRow(task.id, projectId, repo.id, {
    status,
    stageIndex: opts.stageIndex ?? 0,
    stages,
    workflowDef,
  });
  return { id: run.id, taskId: task.id };
}

function makePlanGate(
  r: { id: number; taskId: number },
  fullText: string,
  answer: string | null = null,
  planQuestions: unknown[] | null = null,
): number {
  return makeQuestion(r.taskId, r.id, { fullText, answer, planQuestions }).id;
}

const patchPlan = (base: string, id: number, text: string) =>
  fetch(`${base}/api/questions/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ full_text: text }),
  });

const patchPlanAnswers = (base: string, id: number, selections: (number | null)[]) =>
  fetch(`${base}/api/questions/${id}/plan-answers`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ selections }),
  });

// ---------- PATCH /questions/:id ----------

test('editing a plan awaiting review rewrites the recorded plan text', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'waiting');
  const qid = makePlanGate(r, '# Original plan');
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await patchPlan(base, qid, '# Revised plan\n\n- do less');
      assert.equal(res.status, 200);
      assert.equal(
        one<any>('SELECT full_text FROM questions WHERE id = ?', qid)!.full_text,
        '# Revised plan\n\n- do less',
      );
      const logged = one<any>(`SELECT * FROM task_activity WHERE task_id = ? AND type = 'plan_edited'`, r.taskId);
      assert.ok(logged, 'the edit is recorded on the ticket timeline');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('editing a plan refuses an empty body rather than blanking the plan', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'waiting');
  const qid = makePlanGate(r, '# Original plan');
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await patchPlan(base, qid, '   ');
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /plan text is empty/);
      assert.equal(one<any>('SELECT full_text FROM questions WHERE id = ?', qid)!.full_text, '# Original plan');
    });
  } finally {
    cleanupProject(project.id);
  }
});

// The plan is the document of record for the work, so correcting it must not
// require cancelling the run. Editing an approved plan changes the document, not
// what already ran - reruns are a separate, explicit act.
test('an approved plan can still be corrected, and says so on the timeline', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running');
  const qid = makePlanGate(r, '# Original plan', 'Approve and continue');
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await patchPlan(base, qid, '# Corrected after approval');
      assert.equal(res.status, 200);
      assert.equal(
        one<any>('SELECT full_text FROM questions WHERE id = ?', qid)!.full_text,
        '# Corrected after approval',
      );

      const entry = one<any>(
        `SELECT data FROM task_activity WHERE task_id = ? AND type = 'plan_edited' ORDER BY id DESC LIMIT 1`,
        r.taskId,
      );
      assert.equal(
        JSON.parse(entry.data).settled,
        true,
        'the timeline should record that this edit came after approval',
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a plan on a finished run is still editable, because the record outlives the run', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'canceled');
  const qid = makePlanGate(r, '# Original plan');
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await patchPlan(base, qid, '# Corrected later');
      assert.equal(res.status, 200);
      assert.equal(one<any>('SELECT full_text FROM questions WHERE id = ?', qid)!.full_text, '# Corrected later');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('editing a plan in a project the user cannot reach is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const stranger = makeOwner({ name: 'Test Owner' });
  // Members (not owners) are scoped by project_members, so this one reaches nothing.
  exec(`UPDATE users SET role = 'member' WHERE id = ?`, stranger.id);
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'waiting');
  const qid = makePlanGate(r, '# Original plan');
  try {
    await withApp(stranger.id, runsRouter, async base => {
      const res = await patchPlan(base, qid, '# Not yours');
      assert.equal(res.status, 404); // requireProject hides projects you cannot reach
      assert.equal(one<any>('SELECT full_text FROM questions WHERE id = ?', qid)!.full_text, '# Original plan');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('editing a plan that does not exist is a 404', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  await withApp(owner.id, runsRouter, async base => {
    const res = await patchPlan(base, 999_999, '# Nowhere');
    assert.equal(res.status, 404);
  });
});

// ---------- PATCH /questions/:id/plan-answers ----------

const planQuestions = [
  {
    question: 'Which auth strategy?',
    options: ['JWT', 'Sessions'],
    recommended: 1,
    why: 'Simpler to revoke.',
    selected: null,
  },
];

test('picking a plan answer folds it into the recorded plan text', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'waiting');
  const qid = makePlanGate(r, '# The plan', null, planQuestions);
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await patchPlanAnswers(base, qid, [0]);
      assert.equal(res.status, 200);
      const row = one<any>('SELECT full_text, plan_questions FROM questions WHERE id = ?', qid)!;
      assert.match(row.full_text, /# The plan/);
      assert.match(row.full_text, /Which auth strategy\?.*JWT/s);
      assert.equal(JSON.parse(row.plan_questions)[0].selected, 0);
      const logged = one<any>(
        `SELECT * FROM task_activity WHERE task_id = ? AND type = 'plan_questions_answered'`,
        r.taskId,
      );
      assert.ok(logged, 'answering a plan question is recorded on the ticket timeline');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('an unanswered plan question falls back to the recommended option', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'waiting');
  const qid = makePlanGate(r, '# The plan', null, [
    ...planQuestions,
    {
      question: 'Which store?',
      options: ['SQLite', 'Postgres'],
      recommended: 0,
      why: 'No extra infra.',
      selected: null,
    },
  ]);
  try {
    await withApp(owner.id, runsRouter, async base => {
      // Only the first question is explicitly answered; the second must fall back
      // to its own recommendation rather than defaulting to index 0 or being skipped.
      const res = await patchPlanAnswers(base, qid, [0, null]);
      assert.equal(res.status, 200);
      const row = one<any>('SELECT full_text, plan_questions FROM questions WHERE id = ?', qid)!;
      assert.match(row.full_text, /Which store\?.*SQLite/s);
      assert.equal(JSON.parse(row.plan_questions)[1].selected, 0);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('re-answering a plan question replaces the previous fold instead of stacking another one', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'waiting');
  const qid = makePlanGate(r, '# The plan', null, planQuestions);
  try {
    await withApp(owner.id, runsRouter, async base => {
      await patchPlanAnswers(base, qid, [0]);
      const res = await patchPlanAnswers(base, qid, [1]);
      assert.equal(res.status, 200);
      const row = one<any>('SELECT full_text FROM questions WHERE id = ?', qid)!;
      assert.equal((row.full_text.match(/## Open questions, resolved/g) ?? []).length, 1);
      assert.match(row.full_text, /Sessions/);
      assert.doesNotMatch(row.full_text, /Which auth strategy\?.*JWT/s);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('answering plan questions on a gate that has none is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'waiting');
  const qid = makePlanGate(r, '# The plan');
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await patchPlanAnswers(base, qid, [0]);
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /no open questions/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('answering plan questions in a project the user cannot reach is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const stranger = makeOwner({ name: 'Test Owner' });
  exec(`UPDATE users SET role = 'member' WHERE id = ?`, stranger.id);
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'waiting');
  const qid = makePlanGate(r, '# The plan', null, planQuestions);
  try {
    await withApp(stranger.id, runsRouter, async base => {
      const res = await patchPlanAnswers(base, qid, [0]);
      assert.equal(res.status, 404);
      assert.equal(
        JSON.parse(one<any>('SELECT plan_questions FROM questions WHERE id = ?', qid)!.plan_questions)[0].selected,
        null,
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- POST /runs/:id/messages ----------

const sendMessage = (base: string, runId: number, payload: Record<string, unknown>) =>
  fetch(`${base}/api/runs/${runId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

test('sending a message to a run queues it for the next stage boundary', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await sendMessage(base, r.id, { body: 'slow down and double check the auth flow' });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body, { delivered: 'stage-boundary', message_id: body.message_id });

      const row = one<any>('SELECT * FROM run_messages WHERE id = ?', body.message_id);
      assert.equal(row.body, 'slow down and double check the auth flow');
      assert.equal(row.mode, 'now', 'mode defaults to now when omitted');
      assert.equal(row.role, 'implementer', 'role defaults to implementer when omitted');
      assert.equal(row.status, 'pending');
      assert.equal(row.stage_id, 'implement');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('an empty message body is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await sendMessage(base, r.id, { body: '' });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /say something/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a whitespace-only message body is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await sendMessage(base, r.id, { body: '   \n\t  ' });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /say something/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a message over 2000 characters is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await sendMessage(base, r.id, { body: 'a'.repeat(2001) });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /too long/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('an unknown mode is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await sendMessage(base, r.id, { body: 'hello', mode: 'later' });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /unknown mode/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('an unknown role is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await sendMessage(base, r.id, { body: 'hello', role: 'reviewer' });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /unknown role/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// The verifier was a parallel-stage role; the only agent a message can reach
// now is the stage's own worker, so the old role name reads as unknown.
test('a role from the retired parallel stages is refused like any other unknown role', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await sendMessage(base, r.id, { body: 'hello', role: 'verifier' });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /unknown role/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('sending a message to a run that is not active is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'done', { stages: [stageState('implement', 'done')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await sendMessage(base, r.id, { body: 'hello' });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /not active/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('sending a message to a run in a project the user cannot reach is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const stranger = makeOwner({ name: 'Test Owner' });
  exec(`UPDATE users SET role = 'member' WHERE id = ?`, stranger.id);
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    await withApp(stranger.id, runsRouter, async base => {
      const res = await sendMessage(base, r.id, { body: 'not yours to steer' });
      assert.equal(res.status, 404);
      assert.equal(many<any>('SELECT * FROM run_messages WHERE run_id = ?', r.id).length, 0);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('the pending cap surfaces as a 400 rather than a 500', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    for (let i = 0; i < 20; i++) {
      insert('run_messages', {
        run_id: r.id,
        task_id: r.taskId,
        stage_index: 0,
        stage_id: 'implement',
        role: 'implementer',
        body: `queued ${i}`,
        mode: 'now',
        status: 'pending',
        created_by: owner.id,
        created_at: nowIso(),
        sent_at: null,
        delivered_at: null,
      });
    }
    await withApp(owner.id, runsRouter, async base => {
      const res = await sendMessage(base, r.id, { body: 'one too many' });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /too many messages/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- GET /runs/:id/messages ----------

test("listing a run's messages includes the author's display name", async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    const msgId = insert('run_messages', {
      run_id: r.id,
      task_id: r.taskId,
      stage_index: 0,
      stage_id: 'implement',
      role: 'implementer',
      body: 'check the migration',
      mode: 'interrupt',
      status: 'sent',
      created_by: owner.id,
      created_at: nowIso(),
      sent_at: nowIso(),
      delivered_at: null,
    });
    await withApp(owner.id, runsRouter, async base => {
      const res = await fetch(`${base}/api/runs/${r.id}/messages`);
      assert.equal(res.status, 200);
      const rows = await res.json();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, msgId);
      assert.equal(rows[0].body, 'check the migration');
      assert.equal(rows[0].mode, 'interrupt');
      assert.equal(rows[0].status, 'sent');
      assert.equal(rows[0].author_name, 'Test Owner');
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- POST /runs/:id/messages/:mid/cancel ----------

test('cancelling a pending message removes it', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    const msgId = insert('run_messages', {
      run_id: r.id,
      task_id: r.taskId,
      stage_index: 0,
      stage_id: 'implement',
      role: 'implementer',
      body: 'never mind',
      mode: 'now',
      status: 'pending',
      created_by: owner.id,
      created_at: nowIso(),
      sent_at: null,
      delivered_at: null,
    });
    await withApp(owner.id, runsRouter, async base => {
      const res = await fetch(`${base}/api/runs/${r.id}/messages/${msgId}/cancel`, { method: 'POST' });
      assert.equal(res.status, 200);
      assert.equal(one<any>('SELECT * FROM run_messages WHERE id = ?', msgId), null);
    });
  } finally {
    cleanupProject(project.id);
  }
});

for (const status of ['sent', 'delivered', 'expired']) {
  test(`cancelling a ${status} message is refused`, async () => {
    const owner = makeOwner({ name: 'Test Owner' });
    const project = makeProject({ owner: owner.id });
    const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
    try {
      const msgId = insert('run_messages', {
        run_id: r.id,
        task_id: r.taskId,
        stage_index: 0,
        stage_id: 'implement',
        role: 'implementer',
        body: 'already gone',
        mode: 'now',
        status,
        created_by: owner.id,
        created_at: nowIso(),
        sent_at: nowIso(),
        delivered_at: null,
      });
      await withApp(owner.id, runsRouter, async base => {
        const res = await fetch(`${base}/api/runs/${r.id}/messages/${msgId}/cancel`, { method: 'POST' });
        assert.equal(res.status, 400);
        assert.ok(one<any>('SELECT * FROM run_messages WHERE id = ?', msgId), 'the message is left alone');
      });
    } finally {
      cleanupProject(project.id);
    }
  });
}

test('cancelling a message that does not exist is a 404', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await fetch(`${base}/api/runs/${r.id}/messages/999999/cancel`, { method: 'POST' });
      assert.equal(res.status, 404);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- GET /runs/:id/intervention-options: live state ----------

test('intervention-options reports live:false with not_live_reason "restarted" for a run whose stage was reattached after a restart', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  // Server restarts leave the in-memory live-handle registry empty even though the
  // stage is still marked "running" from before the restart - the process the pid
  // points at survived, but nothing here can write to its stdin anymore.
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await fetch(`${base}/api/runs/${r.id}/intervention-options`);
      assert.equal(res.status, 200);
      const opts = await res.json();
      assert.equal(opts.live, false);
      assert.equal(opts.not_live_reason, 'restarted');
      assert.equal(opts.live_role, null);
      assert.deepEqual(opts.roles, []);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('intervention-options reports not_live_reason "between_stages" before any stage has started', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const opts = await (await fetch(`${base}/api/runs/${r.id}/intervention-options`)).json();
      assert.equal(opts.live, false);
      assert.equal(opts.not_live_reason, 'between_stages');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('intervention-options reports not_live_reason "waiting" while parked on a question', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'waiting', { stages: [stageState('implement', 'waiting')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const opts = await (await fetch(`${base}/api/runs/${r.id}/intervention-options`)).json();
      assert.equal(opts.live, false);
      assert.equal(opts.not_live_reason, 'waiting');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('intervention-options reports not_live_reason "finished" once the run is done', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'done', { stages: [stageState('implement', 'done')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const opts = await (await fetch(`${base}/api/runs/${r.id}/intervention-options`)).json();
      assert.equal(opts.live, false);
      assert.equal(opts.not_live_reason, 'finished');
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- POST /runs/:id/stages/:stageId/say ----------
//
// docs/task-chat-plan.md, step 3: one box per run, one open stage tab. Which of
// the four deliveries happens is entirely sayToStage's call (already covered at
// the service level in stageChat.test.ts); these tests are about the route's
// own job - parsing, authorising, and mapping the runner's errors.

const say = (base: string, runId: number | string, stageId: string, text: string) =>
  fetch(`${base}/api/runs/${runId}/stages/${stageId}/say`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });

test('saying something to a stage that has not started holds it for that stage, and records who sent it', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', {
    stages: [stageState('plan', 'done'), stageState('implement', 'pending')],
  });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await say(base, r.id, 'implement', 'wait for the migration to land first');
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.delivery, 'held');
      assert.deepEqual(body.restarted, []);
      assert.equal(typeof body.intervention_id, 'number');

      const row = one<any>('SELECT * FROM run_interventions WHERE id = ?', body.intervention_id);
      assert.equal(row.stage_id, 'implement');
      assert.equal(row.body, 'wait for the migration to land first');
      assert.equal(row.created_by, owner.id, 'the signed-in user is recorded as the sender');
      assert.equal(row.status, 'pending');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('saying something to a stage in a project the user cannot reach is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const stranger = makeOwner({ name: 'Test Owner' });
  exec(`UPDATE users SET role = 'member' WHERE id = ?`, stranger.id);
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  try {
    await withApp(stranger.id, runsRouter, async base => {
      const res = await say(base, r.id, 'implement', 'not yours to steer');
      assert.equal(res.status, 404);
      assert.equal(many<any>('SELECT * FROM run_interventions WHERE run_id = ?', r.id).length, 0);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('an empty say is refused with a 400 before it reaches the runner', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await say(base, r.id, 'implement', '   ');
      assert.equal(res.status, 400);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a say whose attachment_ids are not ids is refused with a 400 before it reaches the runner', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await fetch(`${base}/api/runs/${r.id}/stages/implement/say`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'with this', attachment_ids: ['not-an-id'] }),
      });
      assert.equal(res.status, 400);
      assert.equal(many<any>('SELECT * FROM run_interventions WHERE run_id = ?', r.id).length, 0);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('saying something with a non-numeric run id is a 400', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  await withApp(owner.id, runsRouter, async base => {
    const res = await say(base, 'nope', 'implement', 'hello');
    assert.equal(res.status, 400);
  });
});

test('saying something to a stage that is not part of the run is a 404', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await say(base, r.id, 'nonexistent-stage', 'hello');
      assert.equal(res.status, 404);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('saying something to a stage parked on a non-gate question is refused until that question is answered', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'waiting', { stages: [stageState('implement', 'waiting')] });
  makeQuestion(r.taskId, r.id, { stageId: 'implement', kind: 'ask', question: 'Which config?' });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await say(base, r.id, 'implement', 'use the staging config');
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, /waiting on a question/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- the stage controls: POST .../stop, .../skip, .../resume ----------
//
// docs/task-chat-plan.md, "The stage controls". stopStage/skipStage/resumeStage
// (services/runner/stageControl.ts) already own the state machine and are
// covered end-to-end in stageControl.test.ts; these tests are about the route's
// own job. skip and resume restart the run in the background once they return
// (stageControl.ts's restartAt), which is why claude.js/gitops.js/finalize.js
// are stubbed at the top of this file - so that background continuation
// resolves against a fake agent instead of a real one.

const stageAction = (base: string, runId: number | string, stageId: string, action: string) =>
  fetch(`${base}/api/runs/${runId}/stages/${stageId}/${action}`, { method: 'POST' });

test('stopping a running stage parks the run without cancelling it', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await stageAction(base, r.id, 'implement', 'stop');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });

      const stages = JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', r.id)!.stages);
      assert.equal(stages[0].status, 'stopped');
      assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', r.id)!.status, 'waiting');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('stopping a stage in a project the user cannot reach is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const stranger = makeOwner({ name: 'Test Owner' });
  exec(`UPDATE users SET role = 'member' WHERE id = ?`, stranger.id);
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    await withApp(stranger.id, runsRouter, async base => {
      const res = await stageAction(base, r.id, 'implement', 'stop');
      assert.equal(res.status, 404);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('stopping with a non-numeric run id is a 400', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  await withApp(owner.id, runsRouter, async base => {
    const res = await stageAction(base, 'nope', 'implement', 'stop');
    assert.equal(res.status, 400);
  });
});

test('stopping a stage that is not part of the run is a 404', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'running')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await stageAction(base, r.id, 'missing', 'stop');
      assert.equal(res.status, 404);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('stopping a stage that is not running is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await stageAction(base, r.id, 'implement', 'stop');
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, /is not running/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('skipping a pending stage marks it skipped and carries the run on', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', {
    stages: [stageState('plan', 'pending'), stageState('implement', 'pending')],
  });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await stageAction(base, r.id, 'plan', 'skip');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });

      const stages = JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', r.id)!.stages);
      assert.equal(stages[0].status, 'skipped');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('skipping a stage in a project the user cannot reach is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const stranger = makeOwner({ name: 'Test Owner' });
  exec(`UPDATE users SET role = 'member' WHERE id = ?`, stranger.id);
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  try {
    await withApp(stranger.id, runsRouter, async base => {
      const res = await stageAction(base, r.id, 'implement', 'skip');
      assert.equal(res.status, 404);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('skipping with a non-numeric run id is a 400', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  await withApp(owner.id, runsRouter, async base => {
    const res = await stageAction(base, 'nope', 'implement', 'skip');
    assert.equal(res.status, 400);
  });
});

test('skipping a stage that is not part of the run is a 404', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await stageAction(base, r.id, 'missing', 'skip');
      assert.equal(res.status, 404);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('skipping a stage that has already finished is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'done', { stages: [stageState('implement', 'done')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await stageAction(base, r.id, 'implement', 'skip');
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, /cannot be skipped/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('resuming a stopped stage puts it back to running', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'waiting', { stages: [stageState('implement', 'stopped')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await stageAction(base, r.id, 'implement', 'resume');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });

      const stages = JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', r.id)!.stages);
      assert.equal(stages[0].status, 'running');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('resuming a stage in a project the user cannot reach is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const stranger = makeOwner({ name: 'Test Owner' });
  exec(`UPDATE users SET role = 'member' WHERE id = ?`, stranger.id);
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'waiting', { stages: [stageState('implement', 'stopped')] });
  try {
    await withApp(stranger.id, runsRouter, async base => {
      const res = await stageAction(base, r.id, 'implement', 'resume');
      assert.equal(res.status, 404);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('resuming with a non-numeric run id is a 400', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  await withApp(owner.id, runsRouter, async base => {
    const res = await stageAction(base, 'nope', 'implement', 'resume');
    assert.equal(res.status, 400);
  });
});

test('resuming a stage that is not part of the run is a 404', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'waiting', { stages: [stageState('implement', 'stopped')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await stageAction(base, r.id, 'missing', 'resume');
      assert.equal(res.status, 404);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('resuming a stage that is not stopped is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await stageAction(base, r.id, 'implement', 'resume');
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, /is not stopped/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- DELETE /runs/:id/held/:interventionId ----------

const withdraw = (base: string, runId: number | string, interventionId: number | string) =>
  fetch(`${base}/api/runs/${runId}/held/${interventionId}`, { method: 'DELETE' });

test('withdrawing a held message marks it withdrawn', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const said = await (await say(base, r.id, 'implement', 'hold this for later')).json();
      const res = await withdraw(base, r.id, said.intervention_id);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
      assert.equal(
        one<any>('SELECT status FROM run_interventions WHERE id = ?', said.intervention_id)!.status,
        'withdrawn',
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('withdrawing a held message in a project the user cannot reach is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const stranger = makeOwner({ name: 'Test Owner' });
  exec(`UPDATE users SET role = 'member' WHERE id = ?`, stranger.id);
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  const interventionId = insert('run_interventions', {
    run_id: r.id,
    task_id: r.taskId,
    body: 'not yours to withdraw',
    mode: 'append',
    status: 'pending',
    stage_id: 'implement',
    created_by: owner.id,
    created_at: nowIso(),
    applied_at: null,
  });
  try {
    await withApp(stranger.id, runsRouter, async base => {
      const res = await withdraw(base, r.id, interventionId);
      assert.equal(res.status, 404);
      assert.equal(one<any>('SELECT status FROM run_interventions WHERE id = ?', interventionId)!.status, 'pending');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('withdrawing with a non-numeric run id is a 400', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  await withApp(owner.id, runsRouter, async base => {
    const res = await withdraw(base, 'nope', 1);
    assert.equal(res.status, 400);
  });
});

test('withdrawing with a non-numeric intervention id is a 400', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await withdraw(base, r.id, 'nope');
      assert.equal(res.status, 400);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('withdrawing a held message that does not exist is a 404', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await withdraw(base, r.id, 999999);
      assert.equal(res.status, 404);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('withdrawing a held message that has already been delivered is refused', async () => {
  const owner = makeOwner({ name: 'Test Owner' });
  const project = makeProject({ owner: owner.id });
  const r = makeRun(project.id, owner.id, 'running', { stages: [stageState('implement', 'pending')] });
  const interventionId = insert('run_interventions', {
    run_id: r.id,
    task_id: r.taskId,
    body: 'already applied',
    mode: 'append',
    status: 'applied',
    stage_id: 'implement',
    created_by: owner.id,
    created_at: nowIso(),
    applied_at: nowIso(),
  });
  try {
    await withApp(owner.id, runsRouter, async base => {
      const res = await withdraw(base, r.id, interventionId);
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, /already been/);
    });
  } finally {
    cleanupProject(project.id);
  }
});
