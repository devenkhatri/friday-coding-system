import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { insert, one, run } from '../db.js';
import { PLANS_DIR, PROJECTS_DIR } from '../env.js';
import { nowIso } from '../util.js';
import type { ClaudeResult } from './claude.js';
import * as docs from './docs.js';

const runClaude = vi.fn();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

const planMode = await import('./planMode.js');

let seq = 0;

// A plan session runs in the project folder, so seeding one has to create it too.
function seedProject(): { projectId: number; projectDir: string; repoPath: string } {
  const now = nowIso();
  const dir = `plan-proj-${++seq}`;
  const projectDir = path.join(PROJECTS_DIR, dir);
  const repoPath = path.join(projectDir, 'repo');
  fs.mkdirSync(repoPath, { recursive: true });
  const projectId = insert('projects', { name: dir, dir, created_by: null, created_at: now });
  insert('repos', {
    project_id: projectId,
    name: 'repo',
    path: repoPath,
    default_branch: 'main',
    has_remote: 0,
    created_at: now,
  });
  return { projectId, projectDir, repoPath };
}

function mockTurn(result: Partial<ClaudeResult>) {
  const cancel = vi.fn();
  runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: true, ...result }), cancel });
  return cancel;
}

// A turn whose result has not landed yet, with a real send/interrupt - the shape an
// interactive runClaude() handle has, unlike mockTurn()'s. Registers as live so a
// message sent while this turn is running has somewhere to go.
function mockLiveTurn() {
  const cancel = vi.fn();
  const send = vi.fn().mockReturnValue(true);
  const interrupt = vi.fn().mockReturnValue(true);
  let resolveTurn!: (r: ClaudeResult) => void;
  const promise = new Promise<ClaudeResult>(r => {
    resolveTurn = r;
  });
  runClaude.mockReturnValueOnce({ promise, cancel, send, interrupt, pid: 4242 });
  return { resolve: resolveTurn, cancel, send, interrupt };
}

async function flush() {
  await new Promise(r => setTimeout(r, 0));
  await new Promise(r => setTimeout(r, 0));
}

// Walks a session to the point where it has a resumable claude session id, which is
// what "break down into tasks" needs.
async function seedSessionWithReply(replyText = 'What happens when the queue backs up?') {
  const { projectId } = seedProject();
  const session = planMode.createSession(projectId, 1, {});
  mockTurn({ ok: true, resultText: replyText, sessionId: 'claude-plan-1', costUsd: 0.01 });
  planMode.sendMessage(session.id, 'Ship a background job queue');
  await flush();
  return { projectId, sessionId: session.id };
}

beforeEach(() => {
  runClaude.mockReset();
});

describe('createSession', () => {
  it('404s on a project that does not exist', () => {
    expect(() => planMode.createSession(999999, 1, {})).toThrow(/project not found/);
  });

  it('falls back to the default model and effort and names untitled whiteboards "New whiteboard"', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, { model: 'nonexistent', effort: 'nuclear' });
    expect(session.model).toBe(planMode.DEFAULT_MODEL);
    expect(session.effort).toBe(planMode.DEFAULT_EFFORT);
    expect(session.name).toBe('New whiteboard');
    expect(session.status).toBe('idle');
  });

  it('keeps a valid model and effort', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, { model: 'opus', effort: 'high' });
    expect(session.model).toBe('opus');
    expect(session.effort).toBe('high');
  });

  it('never exposes claude_session_id or created_by', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 42, {});
    expect(session).not.toHaveProperty('claude_session_id');
    expect(session).not.toHaveProperty('created_by');
  });
});

describe('updateSession', () => {
  it('rejects an unknown model, an unknown effort level, and an empty name', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    expect(() => planMode.updateSession(session.id, { model: 'nonexistent' })).toThrow(/unknown model/);
    expect(() => planMode.updateSession(session.id, { effort: 'bogus' })).toThrow(/unknown effort level/);
    expect(() => planMode.updateSession(session.id, { name: '   ' })).toThrow(/name is required/);
  });

  it('rejects changes while a reply is running', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({ ok: true, resultText: 'q1', sessionId: 'p-1', costUsd: 0 });
    planMode.sendMessage(session.id, 'a plan');
    expect(() => planMode.updateSession(session.id, { effort: 'high' })).toThrow(/progress|busy|running/);
  });
});

describe('model and effort', () => {
  it('runs each effort level with its own turn budget, read-only, and says so in the first prompt', async () => {
    for (const level of planMode.EFFORT_LEVELS) {
      const { projectId } = seedProject();
      const session = planMode.createSession(projectId, 1, { effort: level.value });
      mockTurn({ ok: true, resultText: 'questions', sessionId: `p-${level.value}`, costUsd: 0 });
      planMode.sendMessage(session.id, 'a plan');
      await flush();

      const call = runClaude.mock.calls.at(-1)![0];
      expect(call.effort).toBe(level.value);
      expect(call.maxTurns).toBe(level.maxTurns);
      expect(call.permissionMode).toBe('default');
      expect(call.allowedTools).not.toContain('Edit');
      expect(call.allowedTools).not.toContain('Write');
      expect(call.prompt).toContain(level.label);
    }
  });

  it("runs the turn on the session's chosen model, independently of effort", async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, { model: 'opus', effort: 'low' });
    mockTurn({ ok: true, resultText: 'questions', sessionId: 'p-1', costUsd: 0 });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    const call = runClaude.mock.calls[0][0];
    expect(call.model).toBe('opus');
    expect(call.effort).toBe('low');
  });

  it('tells the agent to decide what it can, ask only what it cannot, and recommend an answer each time', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, { effort: 'medium' });
    mockTurn({ ok: true, resultText: 'plan', sessionId: 'p-1', costUsd: 0 });
    planMode.sendMessage(session.id, 'an idea');
    await flush();

    const prompt = runClaude.mock.calls[0][0].prompt as string;
    expect(prompt).toMatch(/make every decision you reasonably can yourself/i);
    expect(prompt).toMatch(/never more than 2 questions per reply/i);
    expect(prompt).toMatch(/every question comes with your recommendation/i);
    expect(prompt).toMatch(/do not write code/i);
    expect(prompt).toContain('"recommended":0');
  });

  it('stores the recommended answer, its reason, and the ready flag from the decisions line', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({
      ok: true,
      sessionId: 'p-1',
      costUsd: 0,
      resultText:
        'Plan stands. 1. Keep the old API?\nRecommended: Keep it - cheaper.\nFRIDAY_PLAN_QUESTIONS {"ready":true,"questions":[{"question":"Keep the old API?","options":["Keep it","Keep it","Drop it"],"recommended":2,"why":"nobody uses it"}]}',
    });
    planMode.sendMessage(session.id, 'an idea');
    await flush();

    const reply = planMode.getMessages(session.id).at(-1)!;
    expect(reply.ready).toBe(true);
    // The duplicate option is dropped and the recommended index follows its option.
    expect(reply.questions).toEqual([
      { question: 'Keep the old API?', options: ['Keep it', 'Drop it'], recommended: 1, why: 'nobody uses it' },
    ]);
    expect(reply.content).not.toContain('FRIDAY_PLAN_QUESTIONS');
  });

  it('treats a missing or malformed recommendation as none, and a missing ready as not ready', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({
      ok: true,
      sessionId: 'p-1',
      costUsd: 0,
      resultText: 'FRIDAY_PLAN_QUESTIONS {"questions":[{"question":"Which?","options":["A","B"],"recommended":7}]}',
    });
    planMode.sendMessage(session.id, 'an idea');
    await flush();
    const reply = planMode.getMessages(session.id).at(-1)!;
    expect(reply.ready).toBe(false);
    expect(reply.questions[0].recommended).toBe(null);
  });

  // Effort is changeable mid-session, but later turns resume instead of rebuilding
  // the prompt, so it has to ride along on every turn or a change is ignored.
  it('carries the current effort onto resumed turns', async () => {
    const { sessionId } = await seedSessionWithReply();
    planMode.updateSession(sessionId, { effort: 'high' });

    mockTurn({ ok: true, resultText: 'harder questions', sessionId: 'claude-plan-1', costUsd: 0 });
    planMode.sendMessage(sessionId, 'my answers');
    await flush();

    const call = runClaude.mock.calls[1][0];
    expect(call.resume).toBe('claude-plan-1');
    expect(call.effort).toBe('high');
    expect(call.prompt).toContain('[Effort: High');
    expect(call.prompt).toContain('my answers');
  });
});

// Task #28: challenge_level bundled a model and a reasoning effort into one closed
// light/standard/deep/max ladder, so Fable and any effort beyond "Deep" were
// unreachable. Model and effort are now independent dials, picked from the full
// model registry and a five-rung effort ladder respectively.
describe('model and effort are independent dials (task #28)', () => {
  it('can run a plan turn on Fable at any effort level', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, { model: 'fable', effort: 'low' });
    mockTurn({ ok: true, resultText: 'questions', sessionId: 'p-fable', costUsd: 0 });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    const call = runClaude.mock.calls.at(-1)![0];
    expect(call.model).toBe('fable');
    expect(call.effort).toBe('low');
  });

  it("has an effort level beyond the old ladder's top rung", () => {
    expect(planMode.EFFORT_LEVELS.some(l => l.value === 'xhigh')).toBe(true);
  });
});

describe('sendMessage', () => {
  it('names the plan after the first message and records the reply', async () => {
    const { sessionId } = await seedSessionWithReply('Three questions about the queue');
    const detail = planMode.getSessionDetail(sessionId);
    expect(detail.session.name).toBe('Ship a background job queue');
    expect(detail.session.status).toBe('idle');
    expect(detail.session.cost_usd).toBeCloseTo(0.01);
    expect(detail.messages.map(m => m.role)).toEqual(['user', 'assistant']);
    expect(detail.messages[1].content).toBe('Three questions about the queue');
  });

  it('rejects an empty message, and a second message while a non-live turn is running', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    expect(() => planMode.sendMessage(session.id, '  ')).toThrow(/empty/);
    // mockTurn's handle exposes no send/interrupt, the same shape a non-interactive
    // call returns, so this turn never registers as live and a second message still
    // gets the not-live refusal instead of joining it.
    mockTurn({ ok: true, resultText: 'q', sessionId: 'p-1', costUsd: 0 });
    planMode.sendMessage(session.id, 'first');
    expect(() => planMode.sendMessage(session.id, 'second')).toThrow(/restart|interrupted/);
  });

  it('marks the session as errored and records the failure when the turn fails', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({ ok: false, error: 'boom' });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    const detail = planMode.getSessionDetail(session.id);
    expect(detail.session.status).toBe('error');
    expect(detail.messages[1].content).toBe('Error: boom');
  });
});

// Task #27: a plan reply used to be prose only, so every position had to be typed out
// in full. Each reply now also carries the questions it asked with a few plausible
// answers each, which the panel offers as options - without the marker ever reaching
// the transcript, and without free-form answers losing anything.
describe('suggested answers', () => {
  const reply = (questions: unknown) =>
    `1. What happens when the queue backs up?\n2. Who owns retries?\nThe plan is close.\nFRIDAY_PLAN_QUESTIONS ${JSON.stringify({ questions })}`;

  it('asks for the marker in the first prompt and again on every resumed turn', async () => {
    const { sessionId } = await seedSessionWithReply();
    expect(runClaude.mock.calls[0][0].prompt).toContain('FRIDAY_PLAN_QUESTIONS');

    mockTurn({ ok: true, resultText: 'more questions', sessionId: 'claude-plan-1', costUsd: 0 });
    planMode.sendMessage(sessionId, 'my answers');
    await flush();
    expect(runClaude.mock.calls[1][0].prompt).toContain('FRIDAY_PLAN_QUESTIONS');
  });

  it('stores the options and keeps the marker line out of the transcript', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({
      ok: true,
      sessionId: 'p-1',
      costUsd: 0,
      resultText: reply([
        { question: 'Queue backpressure?', options: ['Drop the oldest', 'Reject new work', 'Grow unbounded'] },
        { question: 'Who owns retries?', options: ['The producer', 'The worker'] },
      ]),
    });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    const message = planMode.getSessionDetail(session.id).messages[1];
    expect(message.content).not.toContain('FRIDAY_PLAN_QUESTIONS');
    expect(message.content).toContain('The plan is close.');
    expect(message.questions).toEqual([
      {
        question: 'Queue backpressure?',
        options: ['Drop the oldest', 'Reject new work', 'Grow unbounded'],
        recommended: null,
        why: '',
      },
      { question: 'Who owns retries?', options: ['The producer', 'The worker'], recommended: null, why: '' },
    ]);
  });

  it('leaves a reply without a marker as plain text with no options', async () => {
    const { sessionId } = await seedSessionWithReply('Three questions about the queue');
    const message = planMode.getSessionDetail(sessionId).messages[1];
    expect(message.content).toBe('Three questions about the queue');
    expect(message.questions).toEqual([]);
  });

  it('drops unofferable questions, dedupes options and caps the list', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({
      ok: true,
      sessionId: 'p-1',
      costUsd: 0,
      resultText: reply([
        { question: 'Only one answer?', options: ['Yes', '', '  '] },
        { question: '', options: ['a', 'b'] },
        { question: 'Too many?', options: ['a', 'a', 'b', 'c', 'd', 'e', 'f'] },
        { question: 'Not a list', options: 'nope' },
      ]),
    });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    expect(planMode.getSessionDetail(session.id).messages[1].questions).toEqual([
      { question: 'Too many?', options: ['a', 'b', 'c', 'd', 'e'], recommended: null, why: '' },
    ]);
  });

  it('survives a marker that is not usable JSON', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({
      ok: true,
      sessionId: 'p-1',
      costUsd: 0,
      resultText: 'One question.\nFRIDAY_PLAN_QUESTIONS {"questions": [oops',
    });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    const message = planMode.getSessionDetail(session.id).messages[1];
    expect(message.content).toBe('One question.');
    expect(message.questions).toEqual([]);
  });

  it('offers nothing on a failed turn', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({ ok: false, error: 'boom' });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    const message = planMode.getSessionDetail(session.id).messages[1];
    expect(message.content).toBe('Error: boom');
    expect(message.questions).toEqual([]);
  });
});

// Task #69: a message typed while a reply is already running used to be refused
// outright. With an interactive handle it instead joins the turn already in flight,
// and the reply that eventually lands still has to carry the same markers as any
// other - the breakdown depends on that being true.
describe('sending a message into a running reply (task #69)', () => {
  it('inserts the message as injected, forwards it with a marker reminder to the live handle, and the eventual reply still parses and upserts its documents', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    const live = mockLiveTurn();

    planMode.sendMessage(session.id, 'Ship a background job queue');
    expect(planMode.getSessionDetail(session.id).session.status).toBe('running');
    expect(planMode.getSessionDetail(session.id).session.live).toBe(true);

    planMode.sendMessage(session.id, 'Actually, make it Postgres-backed');

    // Reached the live turn, not queued or refused.
    expect(live.send).toHaveBeenCalledTimes(1);
    const [sent] = live.send.mock.calls[0];
    expect(sent).toContain('Actually, make it Postgres-backed');
    expect(sent).toContain('FRIDAY_PLAN_QUESTIONS');

    const midMessages = planMode.getMessages(session.id);
    const injected = midMessages.find(m => m.content === 'Actually, make it Postgres-backed');
    expect(injected?.injected).toBe(true);
    expect(injected?.role).toBe('user');

    // The turn settles after the injection, exactly as any other turn would.
    live.resolve({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0.01,
      resultText: [
        'Decided: Postgres-backed queue.',
        'FRIDAY_PLAN_QUESTIONS {"ready":true,"questions":[]}',
        'FRIDAY_PLAN_FILES {"files":[{"name":"Overview","content":"Postgres-backed queue"}]}',
      ].join('\n'),
    });
    await flush();

    const detail = planMode.getSessionDetail(session.id);
    expect(detail.session.status).toBe('idle');
    const reply = detail.messages.at(-1)!;
    expect(reply.ready).toBe(true);
    expect(reply.content).not.toContain('FRIDAY_PLAN_QUESTIONS');
    expect(reply.content).not.toContain('FRIDAY_PLAN_FILES');
    expect(detail.files).toEqual([expect.objectContaining({ name: 'Overview', content: 'Postgres-backed queue' })]);
  });

  it('refuses and never reaches the handle once the turn is no longer live (canceled)', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    const live = mockLiveTurn();
    planMode.sendMessage(session.id, 'a plan');

    planMode.cancelMessage(session.id);

    expect(() => planMode.sendMessage(session.id, 'too late')).toThrow(/restart|interrupted/);
    expect(live.send).not.toHaveBeenCalled();

    // Let the canceled turn actually settle instead of leaving the session
    // 'running' forever, the same way the process's own cancel would eventually
    // report back.
    live.resolve({ ok: false, sessionId: null, error: 'canceled' });
    await flush();
    expect(planMode.getSessionDetail(session.id).session.status).toBe('idle');
  });

  it('a breakdown turn cannot be steered: an injected message is refused while it runs', async () => {
    const { sessionId } = await seedSessionWithReply();
    const live = mockLiveTurn();
    const breakdownPromise = planMode.breakdown(sessionId);

    expect(planMode.getSessionDetail(sessionId).session.live).toBe(false);
    expect(() => planMode.sendMessage(sessionId, 'steer the breakdown')).toThrow(/restart|interrupted/);
    expect(live.send).not.toHaveBeenCalled();

    live.resolve({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: 'FRIDAY_PLAN_TASKS {"tasks":[{"title":"Add the queue table","description":"spec","priority":"P1"}]}',
    });
    await breakdownPromise;
  });
});

describe('breakdown', () => {
  it('refuses until the plan has actually been worked through', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    await expect(planMode.breakdown(session.id)).rejects.toThrow(/nothing to break down/);
  });

  it('can read every registered repo, even one outside the project folder, and the prompt names its path', async () => {
    const { projectId } = seedProject();
    const outside = path.join(PROJECTS_DIR, `outside-repo-${++seq}`);
    fs.mkdirSync(outside, { recursive: true });
    insert('repos', {
      project_id: projectId,
      name: 'elsewhere',
      path: outside,
      default_branch: 'main',
      has_remote: 0,
      created_at: nowIso(),
    });
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({ ok: true, resultText: 'q', sessionId: 'claude-plan-out', costUsd: 0 });
    planMode.sendMessage(session.id, 'an idea');
    await flush();
    mockTurn({
      ok: true,
      sessionId: 'claude-plan-out',
      costUsd: 0,
      resultText: 'FRIDAY_PLAN_TASKS {"tasks":[{"title":"T","description":"d","priority":"P2"}]}',
    });
    await planMode.breakdown(session.id);

    const call = runClaude.mock.calls[1][0];
    expect(call.addDirs).toContain(outside);
    expect(call.allowedTools).not.toContain('Edit');
    expect(call.prompt).toContain(outside);
    expect(runClaude.mock.calls[0][0].addDirs).toContain(outside);
  });

  it('resumes the plan session and returns the proposed tasks', async () => {
    const { sessionId } = await seedSessionWithReply();
    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0.02,
      resultText:
        'Here you go.\nFRIDAY_PLAN_TASKS {"tasks":[{"title":"Add the queue table","description":"spec","priority":"P1"},{"title":"Wire the worker","description":"spec 2","priority":"P3"}]}',
    });

    const res = await planMode.breakdown(sessionId);

    expect(runClaude.mock.calls[1][0].resume).toBe('claude-plan-1');
    expect(res.tasks).toEqual([
      {
        title: 'Add the queue table',
        description: 'spec',
        priority: 'P1',
        repo_id: null,
        workflow_id: null,
        touches: [],
        depends_on: [],
        overlap_depends_on: [],
        effort_level: 'standard',
        effort_reason: '',
      },
      {
        title: 'Wire the worker',
        description: 'spec 2',
        priority: 'P3',
        repo_id: null,
        workflow_id: null,
        touches: [],
        depends_on: [],
        overlap_depends_on: [],
        effort_level: 'standard',
        effort_reason: '',
      },
    ]);
    expect(res.cost_usd).toBeCloseTo(0.02);
  });

  // Task #79: a stated maximum reads as a target, so the cap dropping to 6 and the
  // cohesion rule replacing "one ticket per shippable piece" both have to actually
  // reach the model in the prompt, not just live in a constant nobody reads.
  it('tells the model to group by change surface and caps at 6, not 12', async () => {
    const { sessionId } = await seedSessionWithReply();
    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: 'FRIDAY_PLAN_TASKS {"tasks":[{"title":"Add the queue table","description":"spec","priority":"P1"}]}',
    });
    await planMode.breakdown(sessionId);

    const prompt = runClaude.mock.calls[1][0].prompt as string;
    expect(prompt).toMatch(/one ticket per change surface/i);
    expect(prompt).toMatch(/at most 6 tickets/i);
    expect(prompt).not.toMatch(/at most 12 tickets/i);
  });

  it('writes nothing to the board and leaves the session usable afterwards', async () => {
    const { projectId, sessionId } = await seedSessionWithReply();
    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: 'FRIDAY_PLAN_TASKS {"tasks":[{"title":"Add the queue table","description":"spec","priority":"P1"}]}',
    });
    await planMode.breakdown(sessionId);

    expect(one('SELECT id FROM tasks WHERE project_id = ?', projectId)).toBeNull();
    const detail = planMode.getSessionDetail(sessionId);
    expect(detail.session.status).toBe('idle');
    // The proposal is not a conversation turn; it must not land in the transcript.
    expect(detail.messages).toHaveLength(2);
  });

  it('drops untitled entries, defaults an unknown priority, and caps the list at 6', async () => {
    const { sessionId } = await seedSessionWithReply();
    const proposed = [
      { title: '', description: 'no title', priority: 'P1' },
      { title: 'Keep me', description: 'ok', priority: 'urgent' },
      ...Array.from({ length: 20 }, (_, i) => ({ title: `Task ${i}`, description: 'ok', priority: 'P2' })),
    ];
    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: `FRIDAY_PLAN_TASKS ${JSON.stringify({ tasks: proposed })}`,
    });

    const res = await planMode.breakdown(sessionId);
    expect(res.tasks).toHaveLength(6);
    expect(res.tasks[0]).toEqual({
      title: 'Keep me',
      description: 'ok',
      priority: 'P2',
      repo_id: null,
      workflow_id: null,
      touches: [],
      depends_on: [],
      overlap_depends_on: [],
      effort_level: 'standard',
      effort_reason: '',
    });
  });

  // A plan normally spans several repos, and a run works in exactly one, so the
  // breakdown assigns a repo per ticket. The ids come from an agent's JSON, so an
  // invented one - or one belonging to a different project - must never reach the
  // board as a real assignment.
  it('keeps a repo id that belongs to this project and drops one that does not', async () => {
    const { projectId, sessionId } = await seedSessionWithReply();
    const mine = one<any>('SELECT id FROM repos WHERE project_id = ?', projectId).id;

    // A repo in some other project: reachable in the table, not from here.
    const otherProject = insert('projects', {
      name: `other-${Date.now()}`,
      dir: 'other',
      created_by: null,
      created_at: nowIso(),
    });
    const theirs = insert('repos', {
      project_id: otherProject,
      name: 'theirs',
      path: '/tmp/theirs',
      default_branch: 'main',
      has_remote: 0,
      created_at: nowIso(),
    });

    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: `FRIDAY_PLAN_TASKS ${JSON.stringify({
        tasks: [
          { title: 'Mine', description: 'x', priority: 'P2', repo_id: mine },
          { title: 'Theirs', description: 'x', priority: 'P2', repo_id: theirs },
          { title: 'Invented', description: 'x', priority: 'P2', repo_id: 999999 },
        ],
      })}`,
    });

    const res = await planMode.breakdown(sessionId);
    expect(res.tasks.map(t => t.repo_id)).toEqual([mine, null, null]);
  });

  it('normalizes touched paths and caps them at 20 per ticket', async () => {
    const { sessionId } = await seedSessionWithReply();
    const manyPaths = Array.from({ length: 25 }, (_, i) => `dir/file-${i}.ts`);
    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: `FRIDAY_PLAN_TASKS ${JSON.stringify({
        tasks: [
          {
            title: 'Ticket',
            description: 'x',
            priority: 'P2',
            touches: ['./Packages\\Server\\src\\Db.ts', ...manyPaths],
          },
        ],
      })}`,
    });

    const res = await planMode.breakdown(sessionId);
    expect(res.tasks[0].touches).toHaveLength(20);
    expect(res.tasks[0].touches[0]).toBe('packages/server/src/db.ts');
  });

  it('drops a self-edge, a forward/out-of-range edge, and a duplicate depends_on index', async () => {
    const { sessionId } = await seedSessionWithReply();
    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: `FRIDAY_PLAN_TASKS ${JSON.stringify({
        tasks: [
          { title: 'First', description: 'x', priority: 'P2' },
          // 0: a real earlier ticket, kept. 1: itself (self-edge). 2: out of range
          // (only two tickets exist). -1 and 'nope': not a valid index at all. A
          // second 0: a duplicate of the first, valid entry.
          { title: 'Second', description: 'x', priority: 'P2', depends_on: [0, 1, 2, -1, 'nope', 0] },
        ],
      })}`,
    });

    const res = await planMode.breakdown(sessionId);
    expect(res.tasks[1].depends_on).toEqual([0]);
  });

  // The safety net for when the model still over-splits despite the cohesion rule:
  // two same-repo tickets that touch the same file get ordered even though the
  // model itself did not say to.
  it('derives an overlap edge between two same-repo tickets whose touches intersect', async () => {
    const { projectId, sessionId } = await seedSessionWithReply();
    const repoId = one<any>('SELECT id FROM repos WHERE project_id = ?', projectId).id;
    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: `FRIDAY_PLAN_TASKS ${JSON.stringify({
        tasks: [
          {
            title: 'Add the queue table',
            description: 'x',
            priority: 'P2',
            repo_id: repoId,
            touches: ['packages/server/src/db.ts'],
          },
          // Already depends_on: [0] from the model itself, and also overlaps db.ts
          // with it - the derived pass must not add a duplicate edge on top.
          {
            title: 'Wire the worker',
            description: 'x',
            priority: 'P2',
            repo_id: repoId,
            touches: ['packages/server/src/db.ts', 'packages/server/src/scheduler.ts'],
            depends_on: [0],
          },
          {
            title: 'Unrelated UI tweak',
            description: 'x',
            priority: 'P2',
            repo_id: repoId,
            touches: ['packages/web/src/pages/board.tsx'],
          },
          // The actual safety net: the model never said either of these two waits on
          // the other, but they touch the same file, so the edge has to come purely
          // from overlap - and it must be flagged as such in overlap_depends_on.
          {
            title: 'Touches the routes file',
            description: 'x',
            priority: 'P2',
            repo_id: repoId,
            touches: ['packages/server/src/routes/tasks.ts'],
          },
          {
            title: 'Also touches the routes file',
            description: 'x',
            priority: 'P2',
            repo_id: repoId,
            touches: ['packages/server/src/routes/tasks.ts'],
          },
        ],
      })}`,
    });

    const res = await planMode.breakdown(sessionId);
    expect(res.tasks[1].depends_on).toEqual([0]);
    expect(res.tasks[1].overlap_depends_on).toEqual([]);
    expect(res.tasks[2].depends_on).toEqual([]);
    expect(res.tasks[3].depends_on).toEqual([]);
    expect(res.tasks[4].depends_on).toEqual([3]);
    expect(res.tasks[4].overlap_depends_on).toEqual([3]);
  });

  // docs/workflow-simplification-plan.md, Phase 4: the third source of a
  // task's effort level, after the draft agent and the plan stage.
  it('parses effort_level and effort_reason off a ticket', async () => {
    const { sessionId } = await seedSessionWithReply();
    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: `FRIDAY_PLAN_TASKS ${JSON.stringify({
        tasks: [
          {
            title: 'Rewrite the scheduler',
            description: 'x',
            priority: 'P1',
            effort_level: 'deep',
            effort_reason: 'Touches the scheduler, the runner and the ladder.',
          },
        ],
      })}`,
    });

    const res = await planMode.breakdown(sessionId);
    expect(res.tasks[0].effort_level).toBe('deep');
    expect(res.tasks[0].effort_reason).toBe('Touches the scheduler, the runner and the ladder.');
  });

  it('reads a junk or absent effort_level as standard with an empty reason', async () => {
    const { sessionId } = await seedSessionWithReply();
    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: `FRIDAY_PLAN_TASKS ${JSON.stringify({
        tasks: [
          { title: 'No effort field', description: 'x', priority: 'P2' },
          { title: 'Junk effort field', description: 'x', priority: 'P2', effort_level: 'urgent' },
        ],
      })}`,
    });

    const res = await planMode.breakdown(sessionId);
    expect(res.tasks[0].effort_level).toBe('standard');
    expect(res.tasks[0].effort_reason).toBe('');
    expect(res.tasks[1].effort_level).toBe('standard');
    expect(res.tasks[1].effort_reason).toBe('');
  });

  it('asks the model for an effort level and a reason on every ticket', async () => {
    const { sessionId } = await seedSessionWithReply();
    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: 'FRIDAY_PLAN_TASKS {"tasks":[{"title":"Add the queue table","description":"spec","priority":"P1"}]}',
    });
    await planMode.breakdown(sessionId);

    const prompt = runClaude.mock.calls[1][0].prompt as string;
    expect(prompt).toMatch(/effort_level/);
    expect(prompt).toMatch(/light, standard, deep/);
    expect(prompt).toMatch(/effort_reason/);
  });

  it('reports a turn that produced no usable marker, and unsticks the session', async () => {
    const { sessionId } = await seedSessionWithReply();
    mockTurn({ ok: true, sessionId: 'claude-plan-1', costUsd: 0, resultText: 'I would rather not.' });

    await expect(planMode.breakdown(sessionId)).rejects.toThrow(/no usable tasks/);
    expect(planMode.getSessionDetail(sessionId).session.status).toBe('idle');
  });

  it('reports a failed turn', async () => {
    const { sessionId } = await seedSessionWithReply();
    mockTurn({ ok: false, error: 'boom' });
    await expect(planMode.breakdown(sessionId)).rejects.toThrow(/the breakdown failed: boom/);
  });
});

describe('cancelMessage', () => {
  it('rejects canceling a session with no active reply', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    expect(() => planMode.cancelMessage(session.id)).toThrow(/no active reply/);
  });

  it('invokes the in-flight cancel handle and records a canceled message', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    let resolveTurn!: (r: ClaudeResult) => void;
    const cancel = vi.fn();
    runClaude.mockReturnValueOnce({
      promise: new Promise<ClaudeResult>(r => {
        resolveTurn = r;
      }),
      cancel,
    });

    planMode.sendMessage(session.id, 'a plan');
    planMode.cancelMessage(session.id);
    expect(cancel).toHaveBeenCalledOnce();

    resolveTurn({ ok: false, sessionId: 'p-1', error: 'canceled' });
    await flush();

    const detail = planMode.getSessionDetail(session.id);
    expect(detail.session.status).toBe('idle');
    expect(detail.messages[1].content).toBe('(canceled by the user)');
  });
});

describe('readEvents and deleteSession', () => {
  it('brackets each turn with turn_start and turn_done', async () => {
    const { sessionId } = await seedSessionWithReply();
    const types = planMode.readEvents(sessionId).map(e => e.type);
    expect(types).toEqual(['turn_start', 'turn_done']);
  });

  it('removes the session, its messages and its transcript', async () => {
    const { sessionId } = await seedSessionWithReply();
    expect(planMode.readEvents(sessionId).length).toBeGreaterThan(0);

    planMode.deleteSession(sessionId);
    expect(() => planMode.getSessionOrThrow(sessionId)).toThrow(/not found/);
    expect(one('SELECT id FROM plan_messages WHERE session_id = ?', sessionId)).toBeNull();
    expect(planMode.readEvents(sessionId)).toEqual([]);
  });
});

describe('recoverOrphanPlans', () => {
  // Task #37: a session left 'running' with no recorded pid/out_file (e.g. one
  // started before this reattach support existed) cannot be proven dead, so a
  // restart must not reject it - it goes back to idle instead of 'error'.
  it('clears a running session with no recorded process to idle instead of rejecting it', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    insert('plan_messages', { session_id: session.id, role: 'user', content: 'a plan', created_at: nowIso() });
    // No pid/out_file recorded, only the status stuck at 'running' with no in-memory entry.
    run('UPDATE plan_sessions SET status = ? WHERE id = ?', 'running', session.id);

    planMode.recoverOrphanPlans();

    const detail = planMode.getSessionDetail(session.id);
    expect(detail.session.status).toBe('idle');
    expect(detail.messages.at(-1)?.content).toBe('(the in-progress reply was lost to a server restart)');
  });
});

// A whiteboard message that says @doc:<slug> hands the agent the document as a
// file beside the session's other staged files, and says so in the prompt.
describe('document references on the whiteboard', () => {
  it('stages the referenced document for the turn that names it, and only that turn', async () => {
    const { projectId } = seedProject();
    docs.createNote(projectId, {
      title: 'API spec',
      description: 'What the API returns',
      content: '# API',
      userId: null,
    });
    const session = planMode.createSession(projectId, 1, {});

    mockTurn({ ok: true, resultText: 'ok', sessionId: 'claude-plan-docs', costUsd: 0 });
    planMode.sendMessage(session.id, 'Plan the client against @doc:api-spec');
    await flush();
    const prompt = runClaude.mock.calls[0][0].prompt as string;
    const staged = path.join(PLANS_DIR, `plan-${session.id}-files`, 'docs', 'api-spec.md');
    expect(prompt).toContain('## Referenced documents');
    expect(prompt).toContain(`- @doc:api-spec: ${staged} - API spec - What the API returns (text/markdown)`);
    expect(fs.readFileSync(staged, 'utf8')).toBe('# API');

    mockTurn({ ok: true, resultText: 'ok', sessionId: 'claude-plan-docs', costUsd: 0 });
    planMode.sendMessage(session.id, 'Nothing to hand over this time');
    await flush();
    expect(runClaude.mock.calls[1][0].prompt).not.toContain('## Referenced documents');
  });

  it('a message joining a live turn carries its documents too', async () => {
    const { projectId } = seedProject();
    docs.createNote(projectId, { title: 'Brand kit', content: 'colours', userId: null });
    const session = planMode.createSession(projectId, 1, {});
    const live = mockLiveTurn();
    planMode.sendMessage(session.id, 'Start with the layout');
    await flush();

    planMode.sendMessage(session.id, 'Use @doc:brand-kit for the palette');
    const [sent] = live.send.mock.calls[0];
    expect(sent).toContain('Use @doc:brand-kit for the palette');
    expect(sent).toContain('## Referenced documents');
    expect(sent).toContain(path.join(PLANS_DIR, `plan-${session.id}-files`, 'docs', 'brand-kit.md'));
    live.resolve({ ok: true, resultText: 'done', sessionId: 'claude-plan-live', costUsd: 0 });
    await flush();
  });
});
