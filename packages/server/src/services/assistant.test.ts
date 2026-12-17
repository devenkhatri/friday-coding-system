import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { insert, one, many, run, setSetting, update } from '../db.js';
import { nowIso } from '../util.js';
import { log } from '../log.js';
import { makeJob, makeRepo, makeWorkflow } from '../test/fixtures.js';
import { FakeHost } from '../test/fakeHost.js';
import { NullHost, setHost } from './computer/host.js';
import * as jobs from './computer/jobs.js';
import * as audit from './computer/audit.js';
import type { AnyTool } from './computer/registry.js';
import type { ClaudeResult } from './claude.js';

const runClaude = vi.fn();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: vi.fn(),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));
// The warm pool is exercised in its own test; here every turn takes the cold
// path unless a test says otherwise, which the streaming ones at the bottom do,
// because writing a reply as it goes is something only the warm and API paths
// can do.
const warmTurn = vi.fn((..._args: unknown[]): Promise<{ text: string; cost: number; sessionId: string | null }> =>
  Promise.reject(new Error('no warm pool in tests')),
);
const warmPrewarm = vi.fn();
const warmKeepWarm = vi.fn();
const warmReleaseWarm = vi.fn();
const warmEndWarm = vi.fn();
// brainStatus reads this per key; tests set it with warmState.mockReturnValueOnce
// (or leave the 'cold' default) rather than driving the real warm pool, which
// is exercised for real in warmClaude.test.ts.
const warmState = vi.fn((_key: string): 'cold' | 'warming' | 'ready' => 'cold');
vi.mock('./warmClaude.js', () => ({
  warmTurn: (...args: unknown[]) => warmTurn(...args),
  isFresh: () => true,
  prewarm: (...args: unknown[]) => warmPrewarm(...args),
  keepWarm: (...args: unknown[]) => warmKeepWarm(...args),
  releaseWarm: (...args: unknown[]) => warmReleaseWarm(...args),
  endWarm: (...args: unknown[]) => warmEndWarm(...args),
  warmStats: () => ({ sessions: 0, keys: [] }),
  warmState: (key: string) => warmState(key),
}));
const improveStartDraft = vi.fn((..._args: unknown[]) => ({ id: 1, status: 'running' }));
// The real listDrafts shape, straight off the table, so drafting awareness is
// tested against rows rather than against a stub's idea of them.
const improveListDrafts = (projectId: number) =>
  many<any>('SELECT * FROM task_drafts WHERE project_id = ? ORDER BY id', projectId).map(r => ({
    id: r.id,
    project_id: r.project_id,
    status: r.status,
    input: JSON.parse(r.input),
    draft: r.draft ? JSON.parse(r.draft) : null,
  }));
// Deleting is the real thing: dismissing a draft by voice must leave the table in
// the same state the X button does.
const improveDeleteDraft = vi.fn((id: number) => {
  run('DELETE FROM task_drafts WHERE id = ?', id);
});
vi.mock('./improve.js', () => ({
  startDraft: (...args: unknown[]) => improveStartDraft(...args),
  listDrafts: (projectId: number) => improveListDrafts(projectId),
  deleteDraft: (id: number) => improveDeleteDraft(id),
}));

const assistant = await import('./assistant.js');

function reply(result: Partial<ClaudeResult>) {
  runClaude.mockReturnValueOnce({
    promise: Promise.resolve({ ok: true, sessionId: 'as-1', costUsd: 0.001, ...result } as ClaudeResult),
    cancel: vi.fn(),
  });
}
const marker = (obj: object, prose = 'thinking...') => `${prose}\nFRIDAY_ASSIST ${JSON.stringify(obj)}`;

let seq = 0;
function seed() {
  const now = nowIso();
  const userId = insert('users', {
    email: `u${++seq}@x.io`,
    name: 'Jwal',
    role: 'owner',
    password_hash: null,
    avatar_color: '#000',
    created_at: now,
  });
  const projectId = insert('projects', { name: `P${seq}`, dir: `p-${seq}`, created_by: userId, created_at: now });
  insert('project_members', { project_id: projectId, user_id: userId, role: 'admin' });
  const login = insert('tasks', {
    project_id: projectId,
    title: 'Fix login redirect',
    description: '',
    status: 'backlog',
    priority: 'P2',
    position: 1,
    created_by: userId,
    created_at: now,
  });
  const search = insert('tasks', {
    project_id: projectId,
    title: 'Add search box',
    description: '',
    status: 'review',
    priority: 'P1',
    position: 2,
    created_by: userId,
    created_at: now,
  });
  const user = { id: userId, name: 'Jwal', role: 'owner' };
  return { user, projectId, login, search };
}

beforeEach(() => {
  runClaude.mockReset();
  improveStartDraft.mockClear();
  // Back to no warm pool, so a case that queued a warm reply of its own cannot
  // leave one behind for the next.
  warmTurn.mockReset();
  warmTurn.mockImplementation(() => Promise.reject(new Error('no warm pool in tests')));
  warmPrewarm.mockClear();
  warmKeepWarm.mockClear();
  warmReleaseWarm.mockClear();
  warmEndWarm.mockClear();
  warmState.mockReset();
  warmState.mockImplementation(() => 'cold');
});

describe('parseReply', () => {
  it('reads say, actions and done from the marker, and speaks the prose when there is none', () => {
    expect(
      assistant.parseReply(
        marker({ say: 'Moved it.', actions: [{ type: 'update_task', task_id: 1, status: 'ready' }], done: false }),
      ),
    ).toEqual({
      say: 'Moved it.',
      actions: [{ type: 'update_task', task_id: 1, status: 'ready' }],
      done: false,
      correction: null,
    });
    expect(
      assistant.parseReply(
        marker({ say: 'Fixed.', actions: [], correction: { meant: 'the OAuth task', said: 'the auth thing' } }),
      ).correction,
    ).toEqual({ meant: 'the OAuth task', said: 'the auth thing' });
    expect(assistant.parseReply('Just a sentence.')).toEqual({
      say: 'Just a sentence.',
      actions: [],
      done: false,
      correction: null,
    });
    expect(assistant.parseReply(marker({ say: '', actions: [], done: true })).say).toBe('Okay.');
    expect(assistant.parseReply(marker({ actions: [{ nope: 1 }, { type: 'open_task', task_id: 2 }] })).actions).toEqual(
      [{ type: 'open_task', task_id: 2 }],
    );
  });
});

// Task #43: anything on screen can be pressed, not only what has an action of
// its own, and the labels the browser reported are the whole of what is allowed.
describe('matchLabel', () => {
  it('takes an exact label first, then a prefix, then a containment, and nothing else', () => {
    const on = ['Improve', 'Improve with AI', 'Duplicate task'];
    expect(assistant.matchLabel('improve', on)).toBe('Improve');
    expect(assistant.matchLabel('Improve with', on)).toBe('Improve with AI');
    expect(assistant.matchLabel('  duplicate   TASK ', on)).toBe('Duplicate task');
    expect(assistant.matchLabel('task', on)).toBe('Duplicate task');
    expect(assistant.matchLabel('archive', on)).toBe(null);
    expect(assistant.matchLabel('', on)).toBe(null);
  });
});

describe('a turn', () => {
  it('clicks a menu item that has no action of its own, and refuses one that is not on the screen', async () => {
    const { user, projectId } = seed();
    const clickables = ['Task actions', 'Duplicate task', 'Improve with AI'];
    reply({ resultText: marker({ say: 'Duplicated it.', actions: [{ type: 'click', label: 'duplicate task' }] }) });
    const r = await assistant.say(user, 'duplicate this task', {
      path: `/projects/${projectId}/board`,
      project_id: projectId,
      clickables,
    });
    expect(r.actions[0].ok).toBe(true);
    expect(r.actions[0].label).toBe('Clicked "Duplicate task"');
    expect(r.ui).toEqual([{ type: 'click', label: 'Duplicate task' }]);
    // The screen is in the snapshot, which is what makes this general.
    expect(runClaude.mock.calls[0][0].prompt).toContain('"Duplicate task"');

    reply({ resultText: marker({ say: 'Archived.', actions: [{ type: 'click', label: 'Archive project' }] }) });
    const r2 = await assistant.say(user, 'archive the project', {
      path: `/projects/${projectId}/board`,
      project_id: projectId,
      clickables,
    });
    expect(r2.actions[0].ok).toBe(false);
    expect(r2.ui).toEqual([]);
    expect(r2.say).toMatch(/no "Archive project" on this screen/);
  });

  // Step 6.3: a click that follows a navigate in the same action list is aimed
  // at a screen ctx.clickables was never read from, so it cannot be judged
  // against the labels of the screen the person was on when they spoke.
  it('defers a click that follows a navigate in the same turn instead of refusing it', async () => {
    const { user, projectId } = seed();
    reply({
      resultText: marker({
        say: 'Opening it and pressing Generate with AI.',
        actions: [
          { type: 'navigate', to: 'tasks', project_id: projectId },
          { type: 'click', label: 'Generate with AI' },
        ],
      }),
    });
    const r = await assistant.say(user, 'open the board and generate with AI', {
      path: `/projects/${projectId}/plan`,
      project_id: projectId,
      // The label is on the board, not on the Plan page they are on right now.
      clickables: ['New whiteboard'],
    });
    expect(r.actions.map(a => a.ok)).toEqual([true, true]);
    expect(r.actions[1].label).toBe('Will press "Generate with AI" after opening the page');
    expect(r.ui).toEqual([
      { type: 'navigate', path: `/projects/${projectId}/board` },
      { type: 'click', label: 'Generate with AI', deferred: true },
    ]);
  });

  // A click with nothing ahead of it in the same list still has only what the
  // browser reported to go on, exactly as before this step.
  it('still refuses a click with no navigate ahead of it, even when nothing is on screen', async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: 'Pressing it.', actions: [{ type: 'click', label: 'Generate with AI' }] }) });
    const r = await assistant.say(user, 'generate with AI', {
      path: `/projects/${projectId}/plan`,
      project_id: projectId,
      clickables: ['New whiteboard'],
    });
    expect(r.actions[0].ok).toBe(false);
    expect(r.ui).toEqual([]);
    expect(r.say).toMatch(/no "Generate with AI" on this screen/);
  });

  // Task #52: the board has no page scroll, only three columns that scroll on
  // their own, so scrolling is aimed at a region the browser reported - and a
  // plain "scroll down" means the first of them, the list they are looking at.
  it('scrolls the region it was given, defaults to the first one, and refuses one that is not on the screen', async () => {
    const { user, projectId } = seed();
    const scrollables = ['Plan', 'Run console', 'Review'];
    const ctx = { path: `/projects/${projectId}/board`, project_id: projectId, scrollables };

    reply({ resultText: marker({ say: 'Scrolling.', actions: [{ type: 'scroll', direction: 'down' }] }) });
    const r = await assistant.say(user, 'scroll down', ctx);
    expect(r.actions[0].ok).toBe(true);
    expect(r.actions[0].label).toBe('Scrolled down in "Plan"');
    expect(r.ui).toEqual([{ type: 'scroll', label: 'Plan', direction: 'down', amount: 'page' }]);
    // The regions are in the snapshot, which is what makes this general.
    expect(runClaude.mock.calls[0][0].prompt).toContain('"Run console"');

    reply({
      resultText: marker({
        say: 'There.',
        actions: [{ type: 'scroll', direction: 'bottom', target: 'review', amount: 'bit' }],
      }),
    });
    const r2 = await assistant.say(user, 'go to the end of the review column', ctx);
    expect(r2.actions[0].label).toBe('Scrolled to the bottom of "Review"');
    expect(r2.ui).toEqual([{ type: 'scroll', label: 'Review', direction: 'bottom', amount: 'bit' }]);

    reply({
      resultText: marker({ say: 'Scrolling.', actions: [{ type: 'scroll', direction: 'up', target: 'Archive' }] }),
    });
    const r3 = await assistant.say(user, 'scroll the archive up', ctx);
    expect(r3.actions[0].ok).toBe(false);
    expect(r3.ui).toEqual([]);
    expect(r3.say).toMatch(/nothing called "Archive" to scroll/);

    reply({ resultText: marker({ say: 'Scrolling.', actions: [{ type: 'scroll', direction: 'sideways' }] }) });
    const r4 = await assistant.say(user, 'scroll sideways', ctx);
    expect(r4.actions[0].ok).toBe(false);
    expect(r4.say).toMatch(/not one of down, up, top, bottom/);

    reply({ resultText: marker({ say: 'Scrolling.', actions: [{ type: 'scroll', direction: 'down' }] }) });
    const r5 = await assistant.say(user, 'scroll down', { project_id: projectId });
    expect(r5.actions[0].ok).toBe(false);
    expect(r5.say).toMatch(/nothing on this screen scrolls/);
  });

  it('drafts a task via Improve with AI and moves another, reports each action, and resumes the same Claude session next time', async () => {
    const { user, projectId, login } = seed();
    reply({
      resultText: marker({
        say: 'Drafting it and moved the login task to ready.',
        actions: [
          { type: 'create_task', title: 'Write release notes', description: 'Summarise 0.3.', priority: 'P1' },
          // The model only ever sees the login task as its project-scoped number (1
          // here, its raw id is whatever earlier tests left the autoincrement at).
          { type: 'update_task', task_id: 1, status: 'ready' },
        ],
      }),
    });
    const r = await assistant.say(user, 'make a task for release notes, P1, and move the login task to ready', {
      path: `/projects/${projectId}/board`,
      project_id: projectId,
    });

    expect(r.say).toBe('Drafting it and moved the login task to ready.');
    expect(r.actions.map(a => a.ok)).toEqual([true, true]);
    expect(r.actions[0].label).toMatch(/^Drafting "Write release notes"/);
    // Step 6.2: the new draft's id rides along, so the voice assistant can tell
    // the ticket it was asked for finishing from anybody else's - the title
    // cannot do that job, since the drafting agent may rename what it writes.
    expect(r.actions[0].draft_id).toBe(1);
    expect(r.actions[1].label).toMatch(/moved to ready/);
    expect(improveStartDraft).toHaveBeenCalledWith(
      projectId,
      user.id,
      expect.objectContaining({
        title: 'Write release notes',
        description: 'Summarise 0.3.',
        priority: 'P1',
      }),
    );
    // Nothing lands on the board until the draft is reviewed, same as the New Task dialog.
    expect(one<any>('SELECT * FROM tasks WHERE title = ?', 'Write release notes')).toBe(null);
    expect(one<any>('SELECT status FROM tasks WHERE id = ?', login)!.status).toBe('ready');
    expect(r.done).toBe(false);

    // The first prompt carried the snapshot; the second turn resumes the session.
    const first = runClaude.mock.calls[0][0];
    expect(first.prompt).toContain('Fix login redirect');
    expect(first.resume).toBe(null);
    expect(first.allowedTools).toEqual([]);

    reply({ resultText: marker({ say: 'Opened it.', actions: [{ type: 'open_task', task_id: 1 }] }) });
    const r2 = await assistant.say(user, 'open it', { path: `/projects/${projectId}/board`, project_id: projectId });
    expect(runClaude.mock.calls[1][0].resume).toBe('as-1');
    expect(r2.ui).toEqual([
      { type: 'open_task', project_id: projectId, task_id: login, path: `/projects/${projectId}/board?task=${login}` },
    ]);
    expect(r2.session_id).toBe(r.session_id);
  });

  it('answers a query in a second pass of the same turn', async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: '', actions: [{ type: 'query', what: 'task', task_id: 2 }] }) });
    reply({ resultText: marker({ say: 'Add search box is in review at P1, with no spec yet.', actions: [] }) });
    const r = await assistant.say(user, 'read me the search task', { project_id: projectId });
    expect(runClaude).toHaveBeenCalledTimes(2);
    expect(runClaude.mock.calls[1][0].prompt).toContain('Add search box');
    expect(runClaude.mock.calls[1][0].prompt).toContain('Result of query task');
    expect(r.say).toMatch(/in review/);
    expect(r.actions).toEqual([]);
  });

  it('never claims success for an action that failed, and keeps the rules a click would have', async () => {
    const { user, projectId, search } = seed();
    reply({
      resultText: marker({
        say: 'Done.',
        actions: [
          { type: 'update_task', task_id: 2, status: 'running' },
          { type: 'update_task', task_id: 999999, status: 'ready' },
        ],
      }),
    });
    const r = await assistant.say(user, 'move it to running', { project_id: projectId });
    expect(r.actions.map(a => a.ok)).toEqual([false, false]);
    expect(r.say).toMatch(/Could not update task: "running" is managed by Friday/);
    expect(r.say).toMatch(/does not exist/);
    // A bare "Done." is dropped when nothing it could refer to actually happened.
    expect(r.say).not.toMatch(/^Done\./);
    expect(one<any>('SELECT status FROM tasks WHERE id = ?', search)!.status).toBe('review');
  });

  it('never says "Done." for a query that failed - only the failure is spoken', async () => {
    const { user, projectId } = seed();
    reply({
      resultText: marker({
        say: 'Done.',
        actions: [{ type: 'query', what: 'board', project_id: 'not-a-real-project' }],
      }),
    });
    const r = await assistant.say(user, 'how is that other project doing', { project_id: projectId });
    // A failed query is not one of the "actions" the client renders (it never
    // did anything visible), but it still has to be the whole of what is said.
    expect(r.actions).toEqual([]);
    expect(r.say).toBe('Could not query: no project called "not-a-real-project" is available to you');
  });

  it('keeps a non-bare acknowledgement alongside the failure it explains', async () => {
    const { user, projectId } = seed();
    reply({
      resultText: marker({
        say: 'Looking.',
        actions: [{ type: 'query', what: 'task', task_id: 999999 }],
      }),
    });
    const r = await assistant.say(user, 'read me that task', { project_id: projectId });
    expect(r.say).toMatch(/^Looking\. Could not query:/);
  });

  it('records spec history when update_task changes the description, but not for a plain priority bump', async () => {
    const { user, projectId, search } = seed();
    reply({
      resultText: marker({
        say: 'Updated.',
        actions: [{ type: 'update_task', task_id: 2, description: 'A tighter spec.' }],
      }),
    });
    await assistant.say(user, 'rewrite the spec on the search task', { project_id: projectId });
    expect(one<any>('SELECT description FROM tasks WHERE id = ?', search)!.description).toBe('A tighter spec.');
    // seed()'s tasks are inserted straight into the table, bypassing spec.recordCreated,
    // so this first change also triggers the lazy v1 backfill: v1 (blank, backfilled) + v2 (this edit).
    expect(many<any>('SELECT * FROM task_spec_versions WHERE task_id = ?', search).length).toBe(2);

    reply({ resultText: marker({ say: 'Bumped.', actions: [{ type: 'update_task', task_id: 2, priority: 'P0' }] }) });
    await assistant.say(user, 'make it P0', { project_id: projectId });
    // priority alone is not spec history.
    expect(many<any>('SELECT * FROM task_spec_versions WHERE task_id = ?', search).length).toBe(2);
  });

  it('navigates, approves a reviewed task, and ends the session on done', async () => {
    const { user, projectId, search } = seed();
    reply({
      resultText: marker({
        say: 'Approved. Bye!',
        actions: [
          { type: 'approve_task', task_id: 2 },
          { type: 'navigate', to: 'whiteboard' },
        ],
        done: true,
      }),
    });
    const r = await assistant.say(user, 'approve the search task then go to the whiteboard, thanks', {
      project_id: projectId,
    });
    expect(one<any>('SELECT status FROM tasks WHERE id = ?', search)!.status).toBe('done');
    expect(r.ui).toEqual([{ type: 'navigate', path: `/projects/${projectId}/plan` }]);
    expect(r.done).toBe(true);
    expect(one<any>('SELECT status FROM assistant_sessions WHERE id = ?', r.session_id)!.status).toBe('ended');
    expect(assistant.history(user.id).session).toBe(null);
  });

  // null on a task's own workflow_id means Dynamic now, not "pick one for me" -
  // start_task must never resolve it to the project default or to whichever
  // workflow happens to sort first by name.
  it('starts a task with no workflow as Dynamic, never the project default or any other workflow', async () => {
    const { user, projectId, login } = seed();
    makeWorkflow(projectId, { name: 'Bugfix' });
    makeWorkflow(projectId, { name: 'Feature' });
    makeRepo(projectId);
    // The run only needs to start, not finish, for the assertion below.
    runClaude.mockReturnValue({ promise: new Promise(() => {}), cancel: vi.fn() });
    reply({ resultText: marker({ say: 'Started it.', actions: [{ type: 'start_task', task_id: 1 }] }) });
    const r = await assistant.say(user, 'start the login task', { project_id: projectId });
    expect(r.actions[0].ok).toBe(true);
    const startedRun = one<{ workflow_id: number | null; workflow_name: string }>(
      'SELECT workflow_id, workflow_name FROM runs WHERE task_id = ?',
      login,
    );
    expect(startedRun?.workflow_id).toBe(null);
    expect(startedRun?.workflow_name).toBe('Dynamic');
  });

  it('refers to a task by its project task number, not the shared internal id', async () => {
    // Tasks share one global AUTOINCREMENT id across every project (see the comment
    // in routes/tasks.ts). Interleave two projects, the way the board and run_number
    // fix already account for, so the login task's internal id (5th task overall)
    // diverges from its number within its own project (2nd task there).
    const now = nowIso();
    const owner = insert('users', {
      email: `u${++seq}@x.io`,
      name: 'Jwal',
      role: 'owner',
      password_hash: null,
      avatar_color: '#000',
      created_at: now,
    });
    const other = insert('projects', {
      name: `Other${seq}`,
      dir: `other-${seq}`,
      prefix: null,
      created_by: owner,
      created_at: now,
    });
    insert('tasks', {
      project_id: other,
      title: 'Unrelated A',
      description: '',
      status: 'backlog',
      priority: 'P2',
      position: 1,
      created_by: owner,
      created_at: now,
    });
    insert('tasks', {
      project_id: other,
      title: 'Unrelated B',
      description: '',
      status: 'backlog',
      priority: 'P2',
      position: 2,
      created_by: owner,
      created_at: now,
    });
    const projectId = insert('projects', {
      name: `Fri${seq}`,
      dir: `fri-${seq}`,
      prefix: 'FRI',
      created_by: owner,
      created_at: now,
    });
    insert('project_members', { project_id: projectId, user_id: owner, role: 'admin' });
    insert('tasks', {
      project_id: projectId,
      title: 'Fix login redirect',
      description: '',
      status: 'backlog',
      priority: 'P2',
      position: 1,
      created_by: owner,
      created_at: now,
    });
    const login = insert('tasks', {
      project_id: projectId,
      title: 'Add search box',
      description: '',
      status: 'backlog',
      priority: 'P2',
      position: 2,
      created_by: owner,
      created_at: now,
    });
    const user = { id: owner, name: 'Jwal', role: 'owner' };

    // The model was only ever shown "FRI-2" for this task (see the snapshot), so
    // that is the task_id it sends back, not the task's internal id.
    reply({
      resultText: marker({ say: 'Moved it.', actions: [{ type: 'update_task', task_id: 2, status: 'ready' }] }),
    });
    const r = await assistant.say(user, 'move the search task to ready', {
      path: `/projects/${projectId}/board`,
      project_id: projectId,
    });

    // "Add search box" is the 2nd task ever created (internal id), but the 2nd task
    // in project "Fri" too by design of this repro, so assert against the prefixed
    // per-project number the rest of the UI shows (FRI-2), not the raw id.
    expect(r.actions[0].label).toContain('FRI-2');
    expect(r.actions[0].label).not.toContain(`#${login}`);

    const first = runClaude.mock.calls[0][0];
    expect(first.prompt).toContain('FRI-2');
    expect(first.prompt).not.toContain(`#${login} `);
  });

  it('BUG (task #47): a comment addressed to a task by its displayed project number lands on an unrelated task', async () => {
    // The snapshot (see the previous test) shows the model ONLY the project-scoped
    // number, e.g. "FRI-2" - never the raw, globally-shared tasks.id. But every
    // action handler (taskFor in this file) still resolves a.task_id against that
    // raw id. A model told to reply with task_id as a number, and shown no other
    // number for the task, has nothing to send back but the one it was shown - so
    // it collides with whatever unrelated task happens to already hold that raw id.
    const now = nowIso();
    const owner = insert('users', {
      email: `u${++seq}@x.io`,
      name: 'Jwal',
      role: 'owner',
      password_hash: null,
      avatar_color: '#000',
      created_at: now,
    });
    const other = insert('projects', {
      name: `Other${seq}`,
      dir: `other-${seq}`,
      prefix: null,
      created_by: owner,
      created_at: now,
    });
    insert('tasks', {
      project_id: other,
      title: 'Unrelated A',
      description: '',
      status: 'backlog',
      priority: 'P2',
      position: 1,
      created_by: owner,
      created_at: now,
    });
    // The raw id this decoy task lands on is whatever the next global task id is;
    // pad the target project below so its intended task's own project-number lands
    // on that exact same raw id, guaranteeing the collision regardless of how many
    // tasks earlier tests in this file already created.
    const decoy = insert('tasks', {
      project_id: other,
      title: 'Unrelated B',
      description: '',
      status: 'backlog',
      priority: 'P2',
      position: 2,
      created_by: owner,
      created_at: now,
    });

    const projectId = insert('projects', {
      name: `Fri${seq}`,
      dir: `fri-${seq}`,
      prefix: 'FRI',
      created_by: owner,
      created_at: now,
    });
    insert('project_members', { project_id: projectId, user_id: owner, role: 'admin' });
    for (let i = 1; i < decoy; i++) {
      insert('tasks', {
        project_id: projectId,
        title: `Filler ${i}`,
        description: '',
        status: 'backlog',
        priority: 'P2',
        position: i,
        created_by: owner,
        created_at: now,
      });
    }
    const search = insert('tasks', {
      project_id: projectId,
      title: 'Add search box',
      description: '',
      status: 'backlog',
      priority: 'P2',
      position: decoy,
      created_by: owner,
      created_at: now,
    });
    const user = { id: owner, name: 'Jwal', role: 'owner' };

    // "Add search box" is FRI-<decoy> in its own project - the only identifier the
    // model ever saw for it - but its raw id is `search`, not `decoy`.
    reply({
      resultText: marker({
        say: 'Commented.',
        actions: [{ type: 'add_comment', task_id: decoy, body: 'Needs tests' }],
      }),
    });
    await assistant.say(user, `comment on FRI-${decoy} saying it needs tests`, {
      path: `/projects/${projectId}/board`,
      project_id: projectId,
    });

    const onIntendedTask = many<any>('SELECT body FROM comments WHERE task_id = ?', search);
    const onDecoyTask = many<any>('SELECT body FROM comments WHERE task_id = ?', decoy);
    expect(onIntendedTask.map(c => c.body)).toContain('Needs tests');
    expect(onDecoyTask).toEqual([]);
  });

  it('refuses a task in a project the person is not a member of', async () => {
    const { user } = seed();
    const other = insert('projects', { name: 'Other', dir: 'other-x', created_by: null, created_at: nowIso() });
    const foreign = insert('tasks', {
      project_id: other,
      title: 'Secret',
      description: '',
      status: 'backlog',
      priority: 'P2',
      position: 1,
      created_at: nowIso(),
    });
    const member = { ...user, role: 'member' };
    // task_id 1 is "Secret"'s own number within "other", the project the person
    // has open but is not a member of.
    reply({ resultText: marker({ say: 'Opened.', actions: [{ type: 'open_task', task_id: 1 }] }) });
    const r = await assistant.say(member, 'open the secret task', { project_id: other });
    expect(r.actions[0].ok).toBe(false);
    expect(r.ui).toEqual([]);
    expect(many('SELECT * FROM assistant_turns').length).toBeGreaterThan(0);
    run('DELETE FROM tasks WHERE id = ?', foreign);
  });

  // Task #41: voice task creation should reuse the same Improve/Generate with AI
  // pass the New Task dialog runs, instead of the assistant writing the final
  // description itself with no repo-grounding and no routing-field inference.
  it('routes a voice-created task through the same Improve with AI flow as the New Task dialog', async () => {
    const { user, projectId } = seed();
    reply({
      resultText: marker({
        say: 'Created it.',
        actions: [{ type: 'create_task', title: 'Write release notes', description: 'Summarise 0.3.', priority: 'P1' }],
      }),
    });
    await assistant.say(user, 'make a task for release notes, P1', {
      path: `/projects/${projectId}/board`,
      project_id: projectId,
    });

    expect(improveStartDraft).toHaveBeenCalledWith(
      projectId,
      user.id,
      expect.objectContaining({
        title: 'Write release notes',
        description: 'Summarise 0.3.',
        priority: 'P1',
      }),
    );
  });

  // Task #53: told to watch a task-in-progress and act on it later ("once the
  // draft is ready, confirm it and start it"), Friday drops that standing
  // instruction the moment the conversation goes quiet for a while: openSession
  // (line ~92) silently starts a brand-new session once the old one has been
  // idle past SESSION_IDLE_MS, and history is queried scoped to session_id, so
  // nothing said in the old session - including a promise Friday itself made -
  // ever reaches the model again. A person asking Friday to keep an eye on
  // something that takes real time (a draft, a run, a review) has no way to know
  // their instruction quietly evaporated; the next unrelated turn just answers
  // as if the conversation never happened.
  it('BUG (task #53): a standing instruction to act on a task later is lost once the session goes idle', async () => {
    const { user, projectId } = seed();
    reply({
      resultText: marker({
        say: "Will do - I'll confirm and start the release notes draft once it's ready.",
        actions: [],
      }),
    });
    const r1 = await assistant.say(
      user,
      "keep an eye on the release notes draft, and once it's ready confirm it and move it to in progress",
      { path: `/projects/${projectId}/board`, project_id: projectId },
    );
    expect(r1.done).toBe(false);

    // Nothing else happens in this conversation for a while - exactly what "keep
    // an eye on it" implies: the person expects to come back later, not to repeat
    // themselves. Backdate past the idle window the same way real elapsed time would.
    run(
      'UPDATE assistant_sessions SET updated_at = ? WHERE id = ?',
      new Date(Date.now() - 31 * 60 * 1000).toISOString(),
      r1.session_id,
    );

    reply({ resultText: marker({ say: 'Accepted the plan.', actions: [] }) });
    await assistant.say(user, 'accept the plan that is already in progress', {
      path: `/projects/${projectId}/board`,
      project_id: projectId,
    });

    // The standing instruction is still sitting in the old session's turns...
    expect(many('SELECT * FROM assistant_turns WHERE session_id = ?', r1.session_id).length).toBeGreaterThan(0);
    // ...and Friday must still know about it on the very next thing said, whether
    // or not the idle gap started a fresh conversation underneath - a person who
    // said "keep an eye on it" should never have to repeat themselves just because
    // the thing they were waiting on took a while.
    const secondPrompt = runClaude.mock.calls[1][0].prompt as string;
    expect(secondPrompt).toContain('release notes draft');
  });
});

// Voice fix plan 0.2: one structured timing line per turn, in both the renderer
// and here, is how every later speed fix (phases 2-6) proves its number.
describe('the timing line', () => {
  it('logs one line for a plain turn, naming the path that answered and one pass', async () => {
    const { user, projectId } = seed();
    const infoSpy = vi.spyOn(log, 'info').mockImplementation(() => {});
    reply({
      resultText: marker({ say: 'Moved it.', actions: [{ type: 'update_task', task_id: 1, status: 'ready' }] }),
    });
    await assistant.say(user, 'move the login task to ready', { project_id: projectId });

    const calls = infoSpy.mock.calls.filter(c => c[0] === '[assistant] turn');
    expect(calls.length).toBe(1);
    const data = calls[0][1] as any;
    expect(data.passes).toBe(1);
    expect(data.paths).toEqual(['cold']); // no API key and no warm pool in this test setup
    expect(data.brain_ms.length).toBe(1);
    expect(typeof data.total_ms).toBe('number');
    expect(data.needs_screen).toBe(false);
    expect(data.queried).toBe(false);
    expect(data.text_chars).toBe('Moved it.'.length);
    expect(data.session_id).toBeTypeOf('number');
    expect(data.user_id).toBe(user.id);
    infoSpy.mockRestore();
  });

  it('logs two passes and queried true for a turn that looks something up', async () => {
    const { user, projectId } = seed();
    const infoSpy = vi.spyOn(log, 'info').mockImplementation(() => {});
    reply({ resultText: marker({ say: '', actions: [{ type: 'query', what: 'task', task_id: 2 }] }) });
    reply({ resultText: marker({ say: 'Add search box is in review at P1.', actions: [] }) });
    await assistant.say(user, 'read me the search task', { project_id: projectId });

    const calls = infoSpy.mock.calls.filter(c => c[0] === '[assistant] turn');
    expect(calls.length).toBe(1);
    const data = calls[0][1] as any;
    expect(data.passes).toBe(2);
    expect(data.paths).toEqual(['cold', 'cold']);
    expect(data.brain_ms.length).toBe(2);
    expect(data.queried).toBe(true);
    infoSpy.mockRestore();
  });
});

// Task #44 (A): a ticket asked for a minute ago is usually still a draft in the
// Plan column, not a task on the board. Reporting it as missing is a lie.
describe('tickets that are still drafting', () => {
  const seedDraft = (projectId: number, userId: number, input: object, status = 'running') =>
    insert('task_drafts', {
      project_id: projectId,
      status,
      from_scratch: 0,
      input: JSON.stringify(input),
      draft: null,
      error: null,
      cost_usd: 0,
      created_by: userId,
      created_at: nowIso(),
      updated_at: nowIso(),
    });

  it('lists drafting tickets in the snapshot and finds them by search instead of saying no such task', async () => {
    const { user, projectId } = seed();
    const draftId = seedDraft(projectId, user.id, { title: 'Add dark mode', description: 'A toggle in settings.' });

    reply({ resultText: marker({ say: '', actions: [{ type: 'query', what: 'search', text: 'dark mode' }] }) });
    reply({ resultText: marker({ say: 'That one is still drafting in Plan.', actions: [] }) });
    const r = await assistant.say(user, 'where is the dark mode task', {
      path: `/projects/${projectId}/board`,
      project_id: projectId,
    });

    expect(runClaude.mock.calls[0][0].prompt).toContain('Drafting in Plan');
    expect(runClaude.mock.calls[0][0].prompt).toContain('Add dark mode');
    const answer = runClaude.mock.calls[1][0].prompt;
    expect(answer).toContain(`draft ${draftId}`);
    expect(answer).toContain('not on the board yet');
    expect(answer).not.toContain('No task or draft matches');
    expect(r.say).toMatch(/still drafting/);
    run('DELETE FROM task_drafts WHERE id = ?', draftId);
  });

  it('counts drafts on the board query and opens Plan where one is waiting', async () => {
    const { user, projectId } = seed();
    const draftId = seedDraft(projectId, user.id, { title: 'Add dark mode', description: '' }, 'ready');

    reply({ resultText: marker({ say: '', actions: [{ type: 'query', what: 'board' }] }) });
    reply({
      resultText: marker({
        say: 'It is drafting; opening Plan.',
        actions: [{ type: 'open_draft', draft_id: draftId }],
      }),
    });
    const r = await assistant.say(user, 'what is on the board', { project_id: projectId });

    expect(runClaude.mock.calls[1][0].prompt).toContain('1 drafting in Plan');
    expect(r.actions[0].ok).toBe(true);
    expect(r.actions[0].label).toContain('Add dark mode');
    expect(r.ui).toEqual([{ type: 'navigate', path: `/projects/${projectId}/board?draft=${draftId}` }]);
    run('DELETE FROM task_drafts WHERE id = ?', draftId);
  });

  it('says a draft is gone rather than pretending to open it', async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: 'Opening it.', actions: [{ type: 'open_draft', draft_id: 999999 }] }) });
    const r = await assistant.say(user, 'open that draft', { project_id: projectId });
    expect(r.actions[0].ok).toBe(false);
    expect(r.say).toMatch(/no longer exists/);
    expect(r.ui).toEqual([]);
  });
});

// Task #46: a ticket being drafted is thrown away or filed by voice, the same two
// presses the person would make on the dialog in front of them.
describe('discarding and confirming a drafting ticket', () => {
  const seedDraft = (
    projectId: number,
    userId: number,
    over: { status?: string; input?: object; draft?: object | null } = {},
  ) =>
    insert('task_drafts', {
      project_id: projectId,
      status: over.status ?? 'ready',
      from_scratch: 1,
      input: JSON.stringify(
        over.input ?? { title: 'Add dark mode', description: 'A toggle in settings.', priority: 'P2', label_ids: [] },
      ),
      draft:
        over.draft === undefined
          ? JSON.stringify({
              title: 'Add a dark mode toggle',
              description: '## Context\nA toggle in settings.',
              priority: 'P1',
              workflow_id: null,
              repo_id: null,
              label_ids: [],
            })
          : over.draft && JSON.stringify(over.draft),
      error: null,
      cost_usd: 0,
      created_by: userId,
      created_at: nowIso(),
      updated_at: nowIso(),
    });

  beforeEach(() => {
    improveDeleteDraft.mockClear();
  });
  // Every seed() makes its own project, so "did a task appear" is asked of that
  // project rather than of a title another test in this file also used.
  const tasksIn = (projectId: number) => many<any>('SELECT * FROM tasks WHERE project_id = ?', projectId);

  it('discards the draft open in front of them: the row goes, the dialog closes, no task is created', async () => {
    const { user, projectId } = seed();
    const draftId = seedDraft(projectId, user.id);
    const ctx = { path: `/projects/${projectId}/board`, project_id: projectId, draft: { id: draftId } };

    reply({ resultText: marker({ say: 'Thrown away.', actions: [{ type: 'discard_draft' }] }) });
    const r = await assistant.say(user, 'discard this ticket', ctx);

    expect(r.actions[0].ok).toBe(true);
    expect(r.actions[0].label).toMatch(/^Discarded "Add a dark mode toggle"; nothing was saved/);
    expect(improveDeleteDraft).toHaveBeenCalledWith(draftId);
    expect(one('SELECT id FROM task_drafts WHERE id = ?', draftId)).toBe(null);
    // The dialog is showing that draft, so it closes with it.
    expect(r.ui).toEqual([{ type: 'close_draft', draft_id: draftId }]);
    // Only the two tasks seed() made: the draft's contents went nowhere.
    expect(tasksIn(projectId).map(t => t.title)).toEqual(['Fix login redirect', 'Add search box']);
    // The snapshot is what let "this ticket" resolve without an id being said.
    expect(runClaude.mock.calls[0][0].prompt).toContain(`open in front of them on draft ${draftId}`);
  });

  it('closes a form they were typing themselves, which was never saved anywhere', async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: 'Closed it.', actions: [{ type: 'discard_draft' }] }) });
    const r = await assistant.say(user, 'close this, I do not want it', { project_id: projectId, draft: { id: null } });
    expect(r.actions[0].ok).toBe(true);
    expect(r.ui).toEqual([{ type: 'close_draft' }]);
    expect(improveDeleteDraft).not.toHaveBeenCalled();
  });

  it('discards a draft named by id without closing a dialog open on another one', async () => {
    const { user, projectId } = seed();
    const open = seedDraft(projectId, user.id);
    const other = seedDraft(projectId, user.id, {
      input: { title: 'Rename the tabs', description: '' },
      draft: null,
      status: 'error',
    });

    reply({ resultText: marker({ say: 'Gone.', actions: [{ type: 'discard_draft', draft_id: other }] }) });
    const r = await assistant.say(user, 'discard the tabs one', { project_id: projectId, draft: { id: open } });

    expect(r.actions[0].ok).toBe(true);
    expect(one('SELECT id FROM task_drafts WHERE id = ?', other)).toBe(null);
    expect(one('SELECT id FROM task_drafts WHERE id = ?', open)).not.toBe(null);
    expect(r.ui).toEqual([]);
    run('DELETE FROM task_drafts WHERE id = ?', open);
  });

  it('refuses to discard when nothing is being drafted and none was named', async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: 'Done.', actions: [{ type: 'discard_draft' }] }) });
    const r = await assistant.say(user, 'throw it away', { project_id: projectId });
    expect(r.actions[0].ok).toBe(false);
    expect(r.say).toMatch(/nothing is being drafted right now/);
    expect(r.ui).toEqual([]);
  });

  it('confirms a finished draft from the board into Backlog and clears the row', async () => {
    const { user, projectId } = seed();
    const draftId = seedDraft(projectId, user.id);

    reply({
      resultText: marker({ say: 'It is in Backlog.', actions: [{ type: 'confirm_draft', draft_id: draftId }] }),
    });
    const r = await assistant.say(user, 'put the dark mode ticket in backlog', { project_id: projectId });

    const task = tasksIn(projectId).find(t => t.title === 'Add a dark mode toggle')!;
    expect(task).toBeTruthy();
    expect(task.status).toBe('backlog');
    // The written ticket lands, not the line the human first typed.
    expect(task.priority).toBe('P1');
    expect(task.description).toContain('A toggle in settings.');
    expect(r.actions[0].ok).toBe(true);
    expect(r.actions[0].task_id).toBe(task.id);
    expect(one('SELECT id FROM task_drafts WHERE id = ?', draftId)).toBe(null);
    expect(r.ui).toEqual([]);
    // Task #65: confirming an AI draft is accepting AI-written content, so its v1
    // is sourced "improve" rather than the plain "create" a hand-typed ticket gets.
    expect(one<any>('SELECT source FROM task_spec_versions WHERE task_id = ? AND version = 1', task.id)?.source).toBe(
      'improve',
    );
  });

  it("presses the open dialog's own Create, so anything typed into it goes with the ticket", async () => {
    const { user, projectId } = seed();
    const draftId = seedDraft(projectId, user.id);

    reply({ resultText: marker({ say: 'Creating it.', actions: [{ type: 'confirm_draft' }] }) });
    const r = await assistant.say(user, 'create it', { project_id: projectId, draft: { id: draftId } });

    expect(r.ui).toEqual([{ type: 'confirm_draft', draft_id: draftId }]);
    // The dialog files it and dismisses its own draft; the server does neither.
    expect(tasksIn(projectId).map(t => t.title)).toEqual(['Fix login redirect', 'Add search box']);
    expect(improveDeleteDraft).not.toHaveBeenCalled();
    run('DELETE FROM task_drafts WHERE id = ?', draftId);
  });

  it('will not confirm a ticket that is still being written', async () => {
    const { user, projectId } = seed();
    const draftId = seedDraft(projectId, user.id, { status: 'running', draft: null });
    reply({ resultText: marker({ say: 'Done.', actions: [{ type: 'confirm_draft', draft_id: draftId }] }) });
    const r = await assistant.say(user, 'confirm it', { project_id: projectId });
    expect(r.actions[0].ok).toBe(false);
    expect(r.say).toMatch(/being written right now/);
    expect(one('SELECT id FROM task_drafts WHERE id = ?', draftId)).not.toBe(null);
    run('DELETE FROM task_drafts WHERE id = ?', draftId);
  });

  it('tells the brain to discard only on a plain instruction, and touches nothing on unrelated input', async () => {
    const { user, projectId } = seed();
    const draftId = seedDraft(projectId, user.id);

    reply({ resultText: marker({ say: 'Two runs are going.', actions: [] }) });
    const r = await assistant.say(user, 'what is running', { project_id: projectId, draft: { id: draftId } });

    expect(r.actions).toEqual([]);
    expect(r.ui).toEqual([]);
    expect(one('SELECT id FROM task_drafts WHERE id = ?', draftId)).not.toBe(null);
    const prompt = runClaude.mock.calls[0][0].prompt;
    expect(prompt).toContain('discard_draft');
    expect(prompt).toMatch(/Discarding is immediate and cannot be undone/);
    expect(prompt).toMatch(/never discard on a guess/);
    run('DELETE FROM task_drafts WHERE id = ?', draftId);
  });
});

// Task #51: a whiteboard session is thrown away by voice, the same press the
// person would make on its Delete button.
describe('deleting a whiteboard', () => {
  const seedBoard = (projectId: number, userId: number, name: string, status = 'idle') =>
    insert('plan_sessions', {
      project_id: projectId,
      name,
      model: 'sonnet',
      effort: 'medium',
      claude_session_id: null,
      status,
      cost_usd: 0,
      created_by: userId,
      created_at: nowIso(),
      updated_at: nowIso(),
    });

  it('deletes the whiteboard open in front of them and sends them back to the list', async () => {
    const { user, projectId } = seed();
    const boardId = seedBoard(projectId, user.id, 'Billing rewrite');
    const ctx = { path: `/projects/${projectId}/plan`, project_id: projectId, whiteboard_id: boardId };

    reply({ resultText: marker({ say: 'Gone.', actions: [{ type: 'delete_whiteboard' }] }) });
    const r = await assistant.say(user, 'yes, delete this whiteboard', ctx);

    expect(r.actions[0].ok).toBe(true);
    expect(r.actions[0].label).toBe('Deleted the whiteboard "Billing rewrite"');
    expect(one('SELECT id FROM plan_sessions WHERE id = ?', boardId)).toBe(null);
    // They were looking at it, so they do not stay on a session that is gone.
    expect(r.ui).toEqual([{ type: 'navigate', path: `/projects/${projectId}/plan` }]);
    // The snapshot is what let "this whiteboard" resolve without an id being said.
    expect(runClaude.mock.calls[0][0].prompt).toContain(`Whiteboard ${boardId} is open in front of them`);
  });

  it('deletes one named by id without moving them off the one they are looking at', async () => {
    const { user, projectId } = seed();
    const open = seedBoard(projectId, user.id, 'Billing rewrite');
    const other = seedBoard(projectId, user.id, 'Search revamp');

    reply({
      resultText: marker({ say: 'Deleted it.', actions: [{ type: 'delete_whiteboard', whiteboard_id: other }] }),
    });
    const r = await assistant.say(user, 'delete the search revamp whiteboard', {
      project_id: projectId,
      whiteboard_id: open,
    });

    expect(r.actions[0].ok).toBe(true);
    expect(one('SELECT id FROM plan_sessions WHERE id = ?', other)).toBe(null);
    expect(one('SELECT id FROM plan_sessions WHERE id = ?', open)).not.toBe(null);
    expect(r.ui).toEqual([]);
    // Whiteboards are listed by name, which is how a spoken title finds one.
    expect(runClaude.mock.calls[0][0].prompt).toContain(`- whiteboard ${other} [idle] "Search revamp"`);
    run('DELETE FROM plan_sessions WHERE id = ?', open);
  });

  it('asks which one when none was named and none is open, and deletes nothing', async () => {
    const { user, projectId } = seed();
    const boardId = seedBoard(projectId, user.id, 'Billing rewrite');

    reply({ resultText: marker({ say: 'Done.', actions: [{ type: 'delete_whiteboard' }] }) });
    const r = await assistant.say(user, 'delete the whiteboard', {
      path: `/projects/${projectId}/board`,
      project_id: projectId,
    });

    expect(r.actions[0].ok).toBe(false);
    expect(r.say).toMatch(/which whiteboard\?/);
    expect(one('SELECT id FROM plan_sessions WHERE id = ?', boardId)).not.toBe(null);
    expect(r.ui).toEqual([]);
    run('DELETE FROM plan_sessions WHERE id = ?', boardId);
  });

  it('says a whiteboard is gone rather than pretending to delete it', async () => {
    const { user, projectId } = seed();
    reply({
      resultText: marker({ say: 'Deleted it.', actions: [{ type: 'delete_whiteboard', whiteboard_id: 999999 }] }),
    });
    const r = await assistant.say(user, 'delete that whiteboard', { project_id: projectId });
    expect(r.actions[0].ok).toBe(false);
    expect(r.say).toMatch(/no longer exists/);
    expect(r.ui).toEqual([]);
  });

  it('will not delete a whiteboard in a project they are not a member of', async () => {
    const { projectId } = seed();
    const boardId = seedBoard(projectId, 1, 'Billing rewrite');
    const outsider = {
      id: insert('users', {
        email: `out${++seq}@x.io`,
        name: 'Ada',
        role: 'member',
        password_hash: null,
        avatar_color: '#000',
        created_at: nowIso(),
      }),
      name: 'Ada',
      role: 'member',
    };

    reply({
      resultText: marker({ say: 'Deleted it.', actions: [{ type: 'delete_whiteboard', whiteboard_id: boardId }] }),
    });
    const r = await assistant.say(outsider, 'delete that whiteboard', {});

    expect(r.actions[0].ok).toBe(false);
    expect(r.say).toMatch(/not a member/);
    expect(one('SELECT id FROM plan_sessions WHERE id = ?', boardId)).not.toBe(null);
    run('DELETE FROM plan_sessions WHERE id = ?', boardId);
  });

  it('tells the brain to confirm first and touches nothing on unrelated input', async () => {
    const { user, projectId } = seed();
    const boardId = seedBoard(projectId, user.id, 'Billing rewrite');

    reply({ resultText: marker({ say: 'Delete the whiteboard "Billing rewrite"?', actions: [] }) });
    const r = await assistant.say(user, 'what is on the whiteboard', { project_id: projectId, whiteboard_id: boardId });

    expect(r.actions).toEqual([]);
    expect(one('SELECT id FROM plan_sessions WHERE id = ?', boardId)).not.toBe(null);
    const prompt = runClaude.mock.calls[0][0].prompt;
    expect(prompt).toContain('delete_whiteboard');
    expect(prompt).toMatch(/never delete on a guess/);
    run('DELETE FROM plan_sessions WHERE id = ?', boardId);
  });
});

// Task #44 (B): only the client can see the screen, so a look is a round trip.
describe('looking at the screen', () => {
  const shot = { data: Buffer.from('pretend-jpeg').toString('base64'), media_type: 'image/jpeg' };

  it('asks for a screenshot, then answers with it, counting what was said once', async () => {
    const { user, projectId } = seed();
    const ctx = { path: `/projects/${projectId}/board`, project_id: projectId, can_see_screen: true };

    reply({ resultText: marker({ say: 'Let me look.', actions: [{ type: 'look_at_screen' }] }) });
    const first = await assistant.say(user, 'what am I looking at', ctx);
    expect(first.needs_screen).toBe(true);
    expect(first.say).toBe('');
    expect(first.actions).toEqual([]);
    expect(
      many<any>('SELECT role FROM assistant_turns WHERE session_id = ?', first.session_id).map(t => t.role),
    ).toEqual(['user']);

    reply({
      resultText: marker({
        say: 'You are on the board, with the login task open.',
        actions: [{ type: 'look_at_screen' }],
      }),
    });
    const second = await assistant.say(user, 'what am I looking at', ctx, shot);
    expect(second.needs_screen).toBeUndefined();
    expect(second.actions.map(a => a.ok)).toEqual([true]);
    expect(second.say).toMatch(/on the board/);
    // Said once, recorded once, with the answer after it.
    expect(
      many<any>('SELECT role FROM assistant_turns WHERE session_id = ?', first.session_id).map(t => t.role),
    ).toEqual(['user', 'assistant']);
    // The CLI cannot be handed an image, so it is given the file and allowed to read it.
    expect(runClaude.mock.calls[1][0].prompt).toMatch(/Screenshot of their screen/);
    expect(runClaude.mock.calls[1][0].allowedTools).toEqual(['Read']);
  });

  it('says it cannot see the screen from a browser tab rather than asking for one', async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: 'Let me look.', actions: [{ type: 'look_at_screen' }] }) });
    const r = await assistant.say(user, 'what am I looking at', { project_id: projectId });
    expect(r.needs_screen).toBeUndefined();
    expect(r.actions[0].ok).toBe(false);
    expect(r.say).toMatch(/desktop app/);
    expect(runClaude.mock.calls[0][0].prompt).toContain('you cannot see their screen');
  });

  // Step 6.4 gave a screenshot pass Read on the warm path so it would not
  // need a cold start. The readiness wave (docs/voice-fix-plan.md) undid that:
  // reading the CLI's own transcript of a live turn showed the model reaching
  // for Read on a plain spoken question that had no screenshot at all, purely
  // because the tool was sitting there available. Warm sessions now never get
  // a tool, so a screenshot pass always goes to the cold fallback - even when
  // the warm pool would otherwise have answered - exactly as before step 6.4.
  it('sends a screenshot pass to the cold path with Read allowed, never the warm pool', async () => {
    const { user, projectId } = seed();
    const ctx = { path: `/projects/${projectId}/board`, project_id: projectId, can_see_screen: true };
    const infoSpy = vi.spyOn(log, 'info').mockImplementation(() => {});

    // First pass: no screen yet, so this still falls back to the cold path,
    // exactly as the plain "looking at the screen" test above.
    reply({ resultText: marker({ say: 'Let me look.', actions: [{ type: 'look_at_screen' }] }) });
    const first = await assistant.say(user, 'what am I looking at', ctx);
    expect(first.needs_screen).toBe(true);

    // Second pass carries the screenshot. Even though the warm pool would
    // answer if it were asked (the first pass above already used it once, and
    // failed only because the default mock rejects), it must never be asked
    // again for this pass.
    const warmCallsBeforeShot = warmTurn.mock.calls.length;
    warmTurn.mockImplementationOnce(() =>
      Promise.resolve({
        text: marker({ say: 'You are on the board.', actions: [{ type: 'look_at_screen' }] }),
        cost: 0,
        sessionId: 'warm-1',
      }),
    );
    reply({ resultText: marker({ say: 'You are on the board.', actions: [{ type: 'look_at_screen' }] }) });
    const second = await assistant.say(user, 'what am I looking at', ctx, shot);
    expect(second.say).toMatch(/on the board/);
    expect(warmTurn.mock.calls.length).toBe(warmCallsBeforeShot);
    expect(runClaude).toHaveBeenCalledTimes(2);
    expect(runClaude.mock.calls[1][0].allowedTools).toEqual(['Read']);

    const calls = infoSpy.mock.calls.filter(c => c[0] === '[assistant] turn');
    const data = calls[calls.length - 1][1] as any;
    expect(data.paths).toEqual(['cold']);
    infoSpy.mockRestore();
  });
});

// Task #54: acting stays where the person is, but reading has no reason to.
// Anything in any project they are a member of can be looked up, and every
// lookup is a read: nothing here can change anything.
describe('reading across every project', () => {
  // Two projects the same person belongs to, with the second one holding
  // everything a question might be about: a finished task, its run, a whiteboard,
  // a workflow, a repository.
  function twoProjects() {
    const now = nowIso();
    const n = ++seq;
    const userId = insert('users', {
      email: `u${n}@x.io`,
      name: 'Jwal',
      role: 'owner',
      password_hash: null,
      avatar_color: '#000',
      created_at: now,
    });
    const hereName = `Here${n}`;
    const here = insert('projects', {
      name: hereName,
      dir: `here-${n}`,
      prefix: `HERE${n}`,
      created_by: userId,
      created_at: now,
    });
    insert('project_members', { project_id: here, user_id: userId, role: 'admin' });
    insert('tasks', {
      project_id: here,
      title: 'Fix login redirect',
      description: '',
      status: 'backlog',
      priority: 'P2',
      position: 1,
      created_by: userId,
      created_at: now,
    });

    const thereName = `Payments${n}`;
    const therePrefix = `PAY${n}`;
    const there = insert('projects', {
      name: thereName,
      dir: `pay-${n}`,
      prefix: therePrefix,
      created_by: userId,
      created_at: now,
    });
    insert('project_members', { project_id: there, user_id: userId, role: 'admin' });
    const refunds = insert('tasks', {
      project_id: there,
      title: 'Refund webhook retries',
      description: 'Retry the refund webhook three times before giving up.',
      status: 'done',
      priority: 'P1',
      position: 1,
      created_by: userId,
      created_at: now,
      updated_at: now,
    });
    insert('comments', {
      task_id: refunds,
      kind: 'user',
      user_id: userId,
      body: 'Shipped behind a flag.',
      created_at: now,
    });
    insert('task_activity', { task_id: refunds, user_id: userId, type: 'approved', data: '{}', created_at: now });
    const runId = insert('runs', {
      task_id: refunds,
      project_id: there,
      repo_id: 0,
      workflow_name: 'Feature',
      workflow_def: '{}',
      status: 'done',
      stage_index: 1,
      branch: 'friday/refunds',
      worktree: '',
      cost_usd: 1.25,
      stages: JSON.stringify([
        { id: 'plan', title: 'Plan', status: 'done', summary: 'Retry with backoff.' },
        { id: 'implement', title: 'Implement', status: 'done', summary: 'Three attempts, then a dead letter.' },
      ]),
      started_at: now,
      finished_at: now,
    });
    const board = insert('plan_sessions', {
      project_id: there,
      name: 'Dunning rewrite',
      model: 'sonnet',
      effort: 'medium',
      claude_session_id: null,
      status: 'idle',
      cost_usd: 0,
      created_by: userId,
      created_at: now,
      updated_at: now,
    });
    insert('plan_messages', {
      session_id: board,
      role: 'user',
      content: 'How should dunning emails work?',
      created_at: now,
    });
    insert('plan_files', {
      session_id: board,
      name: 'dunning.md',
      content: 'Three emails, then suspend.',
      created_at: now,
      updated_at: now,
    });
    insert('workflows', {
      project_id: there,
      name: 'Feature',
      description: 'Build a feature',
      definition: JSON.stringify({ stages: [{ title: 'Plan' }, { title: 'Implement' }] }),
      created_by: userId,
      created_at: now,
    });
    insert('repos', {
      project_id: there,
      name: 'payments-api',
      path: '/tmp/payments-api',
      default_branch: 'trunk',
      has_remote: 1,
      created_at: now,
    });

    return {
      user: { id: userId, name: 'Jwal', role: 'owner' },
      here,
      hereName,
      there,
      thereName,
      therePrefix,
      refunds,
      runId,
      board,
    };
  }

  // The result of a lookup reaches the model in the second pass of the same turn.
  const secondPrompt = () => runClaude.mock.calls[1][0].prompt as string;

  async function lookUp(user: any, said: string, query: object, ctx: object) {
    reply({ resultText: marker({ say: '', actions: [{ type: 'query', ...query }] }) });
    reply({ resultText: marker({ say: 'Here you go.', actions: [] }) });
    return assistant.say(user, said, ctx);
  }

  it('reads a done task in another project, named the way the app writes it', async () => {
    const { user, here, therePrefix, thereName } = twoProjects();
    await lookUp(
      user,
      `what happened with ${therePrefix} one`,
      { what: 'task', task_id: `${therePrefix}-1` },
      { path: `/projects/${here}/board`, project_id: here },
    );

    expect(secondPrompt()).toContain('Refund webhook retries');
    expect(secondPrompt()).toContain('Retry the refund webhook three times');
    // The answer names where it came from, so nothing is mistaken for this board.
    expect(secondPrompt()).toContain(thereName);
  });

  it("reads another project's board, whiteboards, workflows and repositories by project name", async () => {
    const { user, here, thereName } = twoProjects();
    const ctx = { path: `/projects/${here}/board`, project_id: here };

    await lookUp(user, `how is ${thereName} doing`, { what: 'board', project_id: thereName }, ctx);
    expect(secondPrompt()).toContain(`Board of ${thereName}: 1 done`);

    runClaude.mockReset();
    await lookUp(
      user,
      `what is on the dunning whiteboard in ${thereName}`,
      { what: 'whiteboard', text: 'dunning', project_id: thereName },
      ctx,
    );
    expect(secondPrompt()).toContain('How should dunning emails work?');
    expect(secondPrompt()).toContain('Three emails, then suspend.');

    runClaude.mockReset();
    await lookUp(user, `what workflows does ${thereName} have`, { what: 'workflows', project_id: thereName }, ctx);
    expect(secondPrompt()).toContain('Plan > Implement');

    runClaude.mockReset();
    await lookUp(user, `which repos are in ${thereName}`, { what: 'repos', project_id: thereName }, ctx);
    expect(secondPrompt()).toContain('payments-api');
    expect(secondPrompt()).toContain('trunk');
  });

  it("reads a task's whole history and a finished run stage by stage", async () => {
    const { user, here, therePrefix, runId } = twoProjects();
    const ctx = { path: `/projects/${here}/board`, project_id: here };

    await lookUp(user, 'what happened on the refund task', { what: 'history', task_id: `${therePrefix}-1` }, ctx);
    expect(secondPrompt()).toContain('Shipped behind a flag.');
    expect(secondPrompt()).toContain('approved');
    expect(secondPrompt()).toContain('Feature');

    runClaude.mockReset();
    await lookUp(user, 'read me that run', { what: 'run', run_id: runId }, ctx);
    expect(secondPrompt()).toContain('Three attempts, then a dead letter.');
    expect(secondPrompt()).toContain('1. Plan [done]');
  });

  it('searches every project when asked to, and stays in the open one otherwise', async () => {
    const { user, here } = twoProjects();
    const ctx = { path: `/projects/${here}/board`, project_id: here };

    await lookUp(user, 'find the refund thing', { what: 'search', text: 'refund' }, ctx);
    expect(secondPrompt()).not.toContain('Refund webhook retries');
    expect(secondPrompt()).toMatch(/Search again with project_id "all"/);

    runClaude.mockReset();
    await lookUp(user, 'look everywhere', { what: 'search', text: 'refund', project_id: 'all' }, ctx);
    expect(secondPrompt()).toContain('Refund webhook retries');

    // Whiteboards answer to their names in a search the same way tasks do.
    runClaude.mockReset();
    await lookUp(user, 'find dunning', { what: 'search', text: 'dunning', project_id: 'all' }, ctx);
    expect(secondPrompt()).toMatch(/whiteboard \d+ \[idle\] "Dunning rewrite"/);
  });

  // "How many tasks are in review?" from the dashboard, with no project open, used
  // to come back "no project called 'all' is available to you" - "all" is the
  // obvious thing to say for a question about everything, and the app already has
  // a per-project summary ready for exactly this case.
  it('answers a board query about every project when asked "all" from the dashboard', async () => {
    const { user, hereName, thereName } = twoProjects();
    await lookUp(user, 'how many tasks are in review', { what: 'board', project_id: 'all' }, { path: '/' });
    const prompt = secondPrompt();
    expect(prompt).toContain(`Board of ${hereName}: 1 backlog`);
    expect(prompt).toContain(`Board of ${thereName}: 1 done`);
  });

  it('does the same when project_id is left out and no project is open, instead of asking which one', async () => {
    const { user, hereName, thereName } = twoProjects();
    await lookUp(user, 'how many tasks are in review', { what: 'board' }, { path: '/' });
    const prompt = secondPrompt();
    expect(prompt).toContain(`Board of ${hereName}`);
    expect(prompt).toContain(`Board of ${thereName}`);
  });

  it('still answers just the open project when one is open and none was named', async () => {
    const { user, here, hereName, thereName } = twoProjects();
    const ctx = { path: `/projects/${here}/board`, project_id: here };
    await lookUp(user, 'how is the board doing', { what: 'board' }, ctx);
    const prompt = secondPrompt();
    expect(prompt).toContain(`Board of ${hereName}`);
    expect(prompt).not.toContain(`Board of ${thereName}`);
  });

  it('accepts "every", "everything" and "*" the same way as "all", for runs, workflows and repos too', async () => {
    const { user, thereName } = twoProjects();
    const ctx = { path: '/' };

    await lookUp(user, 'any runs going', { what: 'runs', project_id: 'every' }, ctx);
    expect(secondPrompt()).toContain(`Runs in ${thereName}:`);

    runClaude.mockReset();
    await lookUp(user, 'what workflows are there', { what: 'workflows', project_id: 'everything' }, ctx);
    expect(secondPrompt()).toContain(`Workflows in ${thereName}`);

    runClaude.mockReset();
    await lookUp(user, 'what repos are there', { what: 'repos', project_id: '*' }, ctx);
    expect(secondPrompt()).toContain(`Repositories in ${thereName}`);
  });

  it('leaves "waiting" unchanged: it already reads across every project regardless of project_id', async () => {
    const { user, here } = twoProjects();
    const ctx = { path: `/projects/${here}/board`, project_id: here };
    await lookUp(user, 'what is waiting on me', { what: 'waiting', project_id: 'all' }, ctx);
    expect(secondPrompt()).toContain('Nothing is waiting on you.');
  });

  // Task #122: a question the counter agent is deciding on Autopilot is not
  // waiting on the person - "what is waiting on me" must not list it, and a
  // project's one-line summary must not count it, or the assistant contradicts
  // the list it summarises. Once the agent parks the question, it is theirs.
  it('lists and counts only the questions a person actually owns, not one the counter agent is deciding', async () => {
    const { user, here, hereName } = twoProjects();
    const now = nowIso();
    const ask = (title: string, question: string, verdict: string) => {
      const taskId = insert('tasks', {
        project_id: here,
        title,
        description: '',
        status: 'waiting',
        priority: 'P2',
        position: 2,
        autopilot: 1,
        created_by: user.id,
        created_at: now,
      });
      const runId = insert('runs', {
        task_id: taskId,
        project_id: here,
        repo_id: 0,
        workflow_name: 'Feature',
        workflow_def: '{}',
        status: 'waiting',
        stage_index: 0,
        branch: 'friday/x',
        worktree: '',
        cost_usd: 0,
        stages: '[]',
        started_at: now,
        finished_at: null,
      });
      const questionId = insert('questions', {
        task_id: taskId,
        run_id: runId,
        stage_id: 'plan',
        stage_index: 0,
        kind: 'gate',
        question,
        options: '["Approve and continue"]',
        context: '',
        full_text: null,
        plan_questions: null,
        answer: null,
        answered_by: null,
        created_at: now,
        answered_at: null,
      });
      insert('decisions', {
        project_id: here,
        task_id: taskId,
        run_id: runId,
        question_id: questionId,
        stage_id: 'plan',
        kind: 'gate',
        verdict,
        answer: null,
        reasoning: '',
        cost_usd: 0,
        created_at: now,
        decided_at: verdict === 'pending' ? null : now,
      });
    };
    ask('Being decided', 'Is the plan sound?', 'pending');
    ask('Parked', 'Keep the old menu?', 'park');

    await lookUp(user, 'what is waiting on me', { what: 'waiting' }, { path: '/' });
    expect(secondPrompt()).toContain('Keep the old menu?');
    expect(secondPrompt()).not.toContain('Is the plan sound?');

    runClaude.mockReset();
    await lookUp(user, 'how are my projects', { what: 'projects' }, { path: '/' });
    expect(secondPrompt()).toMatch(new RegExp(`"${hereName}".*, 1 question waiting`));
  });

  it('tells the model in the catalogue that "all" also works for board, runs, workflows and repos', async () => {
    const { user } = twoProjects();
    reply({ resultText: marker({ say: 'Hi.', actions: [] }) });
    await assistant.say(user, 'hello', { path: '/' });
    const prompt = runClaude.mock.calls[0][0].prompt as string;
    expect(prompt).toContain(
      'For board, runs, workflows and repos, project_id "all" (or "every"/"everything") means every project they can read',
    );
  });

  it('summarises every project in the snapshot when none is open, and lists them on request', async () => {
    const { user, thereName } = twoProjects();
    await lookUp(user, 'what is going on', { what: 'projects' }, { path: '/' });

    // The snapshot alone already answers "how is everything going".
    expect(runClaude.mock.calls[0][0].prompt).toContain(`"${thereName}"`);
    expect(runClaude.mock.calls[0][0].prompt).toMatch(/Every project you can read/);
    expect(secondPrompt()).toContain('1 done');
  });

  it('reads what Friday has learned, by tier', async () => {
    const { user, here } = twoProjects();
    const memoryService = await import('./memory.js');
    memoryService.writeFile(
      'global',
      null,
      'lessons',
      '# Friday memory - global tier\n- Reproduce a bug before fixing it.',
    );

    await lookUp(user, 'what have you learned', { what: 'memory', tier: 'global' }, { project_id: here });
    expect(secondPrompt()).toContain('Reproduce a bug before fixing it.');
  });

  it('reaches no further than the projects the person is a member of', async () => {
    const { therePrefix, thereName, board } = twoProjects();
    const outsider = {
      id: insert('users', {
        email: `out${++seq}@x.io`,
        name: 'Ada',
        role: 'member',
        password_hash: null,
        avatar_color: '#000',
        created_at: nowIso(),
      }),
      name: 'Ada',
      role: 'member',
    };

    // A refused lookup answers nothing back: there is no second pass to leak into,
    // and what the person hears is that Friday could not read it.
    reply({
      resultText: marker({
        say: 'Reading it.',
        actions: [{ type: 'query', what: 'task', task_id: `${therePrefix}-1` }],
      }),
    });
    const r = await assistant.say(outsider, 'read me the refund task', {});
    expect(runClaude).toHaveBeenCalledTimes(1);
    expect(r.say).toMatch(/no project you can read has the prefix/);
    expect(r.say).not.toContain('Retry the refund webhook');

    reply({
      resultText: marker({ say: 'Looking.', actions: [{ type: 'query', what: 'board', project_id: thereName }] }),
    });
    const r2 = await assistant.say(outsider, `how is ${thereName} doing`, {});
    expect(r2.say).toMatch(new RegExp(`no project called "${thereName}" is available to you`));

    reply({
      resultText: marker({
        say: 'Reading it.',
        actions: [{ type: 'query', what: 'whiteboard', whiteboard_id: board }],
      }),
    });
    const r3 = await assistant.say(outsider, 'read me that whiteboard', {});
    expect(r3.say).toMatch(/not a member of that project/);
    expect(r3.say).not.toContain('Three emails, then suspend.');
  });

  it('never reads out a secret, and changes nothing at all', async () => {
    const { user, here, therePrefix, thereName, runId, board } = twoProjects();
    const ctx = { path: `/projects/${here}/board`, project_id: here };
    setSetting('anthropic_api_key_backup', 'sk-ant-do-not-say-this');
    insert('github_connections', {
      project_id: here,
      user_id: user.id,
      login: 'jwal',
      access_token: 'gho-do-not-say-this',
      scope: 'repo',
      created_at: nowIso(),
    });

    // Everything Friday can look up, run once against the same data.
    const queries: Record<string, unknown>[] = [
      { what: 'task', task_id: `${therePrefix}-1` },
      { what: 'history', task_id: `${therePrefix}-1` },
      { what: 'run', run_id: runId },
      { what: 'projects' },
      { what: 'board', project_id: thereName },
      { what: 'runs', project_id: thereName },
      { what: 'waiting' },
      { what: 'search', text: 'refund', project_id: 'all' },
      { what: 'whiteboard', whiteboard_id: board },
      { what: 'memory' },
      { what: 'workflows', project_id: thereName },
      { what: 'repos', project_id: thereName },
    ];
    // Everything a lookup touches, before and after: a read that writes would move one of these.
    const projectData = () =>
      JSON.stringify(
        [
          'projects',
          'project_members',
          'tasks',
          'comments',
          'task_activity',
          'runs',
          'questions',
          'plan_sessions',
          'plan_messages',
          'plan_files',
          'workflows',
          'repos',
          'labels',
          'task_drafts',
          'settings',
          'github_connections',
        ].map(t => many<any>(`SELECT * FROM ${t}`)),
      );

    const before = projectData();
    const said: string[] = [];
    for (const q of queries) {
      runClaude.mockReset();
      await lookUp(user, 'tell me about it', q, ctx);
      said.push(secondPrompt());
    }

    expect(projectData()).toBe(before);
    expect(said.join('\n')).not.toContain('sk-ant-do-not-say-this');
    expect(said.join('\n')).not.toContain('gho-do-not-say-this');
    // The lookups did run: this is not an empty assertion.
    expect(said.join('\n')).toContain('Refund webhook retries');
  });
});

// Step 4.2: the brain writes the sentences to be spoken first and the marker
// line with its actions last, so the prose can go to the client as it arrives
// and be spoken while the rest is still being written. Two things must never
// happen: a word of the marker line read out loud, and prose from a reply that
// was only a lookup left standing as though it were the answer.
describe('the reply, streamed as it is written', () => {
  it('holds back only what could still be the marker, so the first sentence goes out at once', () => {
    const s = new assistant.ProseStream();
    expect(s.push('Two are in review.')).toBe('Two are in review.');
    expect(s.push(' Want me to open one?')).toBe(' Want me to open one?');
  });

  it('never lets a word of the marker line through, however it is chopped up', () => {
    const s = new assistant.ProseStream();
    const full = 'Moved it.\nFRIDAY_ASSIST {"say":"Moved it.","actions":[],"done":false}';
    let out = '';
    for (const ch of full) out += s.push(ch);
    expect(out).toBe('Moved it.\n');

    const whole = new assistant.ProseStream();
    expect(whole.push(full)).toBe('Moved it.\n');
    expect(whole.push(' and more')).toBe('');
  });

  it('does not mistake prose that merely starts like the marker for the marker', () => {
    const s = new assistant.ProseStream();
    expect(s.push('FRID')).toBe('');
    expect(s.push('AY is the day it lands.')).toBe('FRIDAY is the day it lands.');
  });

  it('sends the spoken prose on as the brain writes it, and the turn itself at the end', async () => {
    const { user, projectId } = seed();
    const full = marker({ say: 'Two are in review.', actions: [] }, 'Two are in review.');
    warmTurn.mockImplementationOnce((..._args: unknown[]) => {
      const opts = _args[2] as { onDelta?: (t: string) => void };
      for (const ch of full) opts.onDelta?.(ch);
      return Promise.resolve({ text: full, cost: 0, sessionId: 'warm-1' });
    });

    const deltas: string[] = [];
    let resets = 0;
    const r = await assistant.say(user, 'what is in review', { project_id: projectId }, null, {
      onDelta: t => deltas.push(t),
      onReset: () => {
        resets++;
      },
    });

    expect(deltas.join('')).toBe('Two are in review.\n');
    expect(deltas.join('')).not.toContain('FRIDAY');
    expect(resets).toBe(0);
    expect(r.say).toBe('Two are in review.');
  });

  it('takes the prose back when the reply it came from turns out to be a lookup', async () => {
    const { user, projectId } = seed();
    const first = marker({ say: '', actions: [{ type: 'query', what: 'task', task_id: 2 }] }, 'Let me check.');
    const second = marker({ say: 'Add search box is in review.', actions: [] }, 'Add search box is in review.');
    for (const text of [first, second])
      warmTurn.mockImplementationOnce((..._args: unknown[]) => {
        const opts = _args[2] as { onDelta?: (t: string) => void };
        opts.onDelta?.(text);
        return Promise.resolve({ text, cost: 0, sessionId: 'warm-1' });
      });

    const deltas: string[] = [];
    let resets = 0;
    await assistant.say(user, 'read me the search task', { project_id: projectId }, null, {
      onDelta: t => deltas.push(t),
      onReset: () => {
        resets++;
      },
    });

    expect(resets).toBe(1);
    expect(deltas).toEqual(['Let me check.\n', 'Add search box is in review.\n']);
  });

  it('answers a caller that asked for no stream exactly as it did before', async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: 'Two are in review.', actions: [] }, 'Two are in review.') });
    const r = await assistant.say(user, 'what is in review', { project_id: projectId });
    expect(r.say).toBe('Two are in review.');
  });
});

// The prompt is what makes the streaming possible at all: prose first, marker
// last, and nothing spoken at all in a reply that is only a lookup.
describe('the output rules in the prompt', () => {
  it('asks for the spoken prose before the marker line, and for none of it on a lookup', async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: 'Okay.', actions: [] }) });
    await assistant.say(user, 'hello', { project_id: projectId });
    const prompt = String(runClaude.mock.calls[0][0].prompt);

    expect(prompt).toMatch(/Write what they should hear FIRST/);
    expect(prompt).toMatch(/as the LAST line of the reply/);
    expect(prompt).toMatch(/query or look_at_screen, write NO prose at all/);
  });

  it('tells the model to keep say under 25 words and to lead with the answer since it is spoken as it streams', async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: 'Okay.', actions: [] }) });
    await assistant.say(user, 'hello', { project_id: projectId });
    const prompt = String(runClaude.mock.calls[0][0].prompt);

    expect(prompt).toMatch(/under 25 words/);
    expect(prompt).toMatch(/spoken aloud sentence by sentence as you write it/);
  });
});

// Voice latency (docs/voice-fix-plan.md, Findings B and Phase 6): the pass
// that answers the person out loud runs on the fast talk model, in its own
// warm process; the pass that finishes a turn after a lookup runs on the
// slower, more careful query model, in a second warm process that never saw
// pass 1 and so is given everything it needs in one message.
describe('the talk and query models', () => {
  it('answers a plain turn on the talk model, whichever brain path is used', async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: 'Moved it.', actions: [] }) });
    await assistant.say(user, 'move it to ready', { project_id: projectId });
    expect(runClaude.mock.calls[0][0].model).toBe('haiku');
  });

  it("runs a query turn's second pass on the query model, on the cold path", async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: '', actions: [{ type: 'query', what: 'task', task_id: 2 }] }) });
    reply({ resultText: marker({ say: 'Add search box is in review.', actions: [] }) });
    await assistant.say(user, 'read me the search task', { project_id: projectId });
    expect(runClaude).toHaveBeenCalledTimes(2);
    expect(runClaude.mock.calls[0][0].model).toBe('haiku');
    expect(runClaude.mock.calls[1][0].model).toBe('sonnet');
  });

  it("runs pass 1 on the talk model's own warm process, keyed to this user and this pass", async () => {
    const { user, projectId } = seed();
    warmTurn.mockImplementationOnce(() =>
      Promise.resolve({ text: marker({ say: 'Moved it.', actions: [] }), cost: 0, sessionId: 'warm-1' }),
    );
    await assistant.say(user, 'move it to ready', { project_id: projectId });
    expect(runClaude).not.toHaveBeenCalled();
    expect(warmTurn.mock.calls[0][0]).toBe(`assistant:${user.id}:talk`);
    expect((warmTurn.mock.calls[0][2] as { model?: string }).model).toBe('haiku');
  });

  it("runs pass 2 on the query model's own warm process, self-contained with pass 1's reply and the results", async () => {
    const { user, projectId } = seed();
    const firstText = marker({ say: '', actions: [{ type: 'query', what: 'task', task_id: 2 }] }, 'Let me check.');
    const secondText = marker({ say: 'Add search box is in review.', actions: [] });
    warmTurn
      .mockImplementationOnce(() => Promise.resolve({ text: firstText, cost: 0, sessionId: 'warm-1' }))
      .mockImplementationOnce(() => Promise.resolve({ text: secondText, cost: 0, sessionId: 'warm-2' }));

    const r = await assistant.say(user, 'read me the search task', { project_id: projectId });

    expect(warmTurn).toHaveBeenCalledTimes(2);
    expect(warmTurn.mock.calls[0][0]).toBe(`assistant:${user.id}:talk`);
    expect(warmTurn.mock.calls[1][0]).toBe(`assistant:${user.id}:query`);
    expect((warmTurn.mock.calls[1][2] as { model?: string }).model).toBe('sonnet');
    // Pass 2's process never saw pass 1, so it gets a full, self-contained
    // prompt: what pass 1 said, and the query results, ending with the usual
    // instruction to give the final reply.
    const secondPrompt = warmTurn.mock.calls[1][1] as string;
    expect(secondPrompt).toContain('Let me check.');
    expect(secondPrompt).toContain('Result of query task');
    expect(secondPrompt).toContain('Now give the final reply');
    expect(r.say).toMatch(/in review/);
  });

  it('lets the settings override the default talk and query models', async () => {
    const { user, projectId } = seed();
    setSetting('assistant_talk_model', 'claude-haiku-4-5-20251001');
    setSetting('assistant_query_model', 'claude-opus-5');
    reply({ resultText: marker({ say: '', actions: [{ type: 'query', what: 'task', task_id: 2 }] }) });
    reply({ resultText: marker({ say: 'Add search box is in review.', actions: [] }) });
    await assistant.say(user, 'read me the search task', { project_id: projectId });
    expect(runClaude.mock.calls[0][0].model).toBe('claude-haiku-4-5-20251001');
    expect(runClaude.mock.calls[1][0].model).toBe('claude-opus-5');
    setSetting('assistant_talk_model', '');
    setSetting('assistant_query_model', '');
  });
});

// Voice latency: the instructions and the action catalogue used to ride on
// every first prompt; now they are the warm processes' own system prompt
// (docs/voice-fix-plan.md, Findings B and Phase 6), so the per-turn message a
// warm process is actually sent has to be the terse shape even on its very
// first real turn, or the point of moving them out is lost.
describe('the warm processes are plain brains', () => {
  it('spawns the talk process with a system prompt, and sends the per-turn shape as its own message', async () => {
    const { user, projectId } = seed();
    warmTurn.mockImplementationOnce(() =>
      Promise.resolve({ text: marker({ say: 'Moved it.', actions: [] }), cost: 0, sessionId: 'warm-1' }),
    );
    await assistant.say(user, 'move it to ready', { project_id: projectId });

    const opts = warmTurn.mock.calls[0][2] as { systemPrompt?: string; noMcp?: boolean };
    expect(opts.noMcp).toBe(true);
    expect(opts.systemPrompt).toContain('## How to behave');
    expect(opts.systemPrompt).toContain(`talking with ${user.name}`);

    const prompt = warmTurn.mock.calls[0][1] as string;
    expect(prompt).toContain('[Snapshot now]');
    expect(prompt).not.toContain('## How to behave');
    expect(prompt).not.toContain('## Actions you can take');
  });

  it('gives a fresh process the recap when the DB session already has turns it never saw', async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: 'Noted.', actions: [] }) });
    await assistant.say(user, 'the release notes draft needs a look', { project_id: projectId });

    warmTurn.mockImplementationOnce(() =>
      Promise.resolve({ text: marker({ say: 'On it.', actions: [] }), cost: 0, sessionId: 'warm-1' }),
    );
    await assistant.say(user, 'go ahead', { project_id: projectId });

    // Call 0 is the first say()'s own warm attempt, which the default mock
    // rejects (falling back to the cold reply queued above); call 1 is the
    // second say()'s, the one mocked to succeed.
    const prompt = warmTurn.mock.calls[1][1] as string;
    expect(prompt).toContain('Earlier in this conversation');
    expect(prompt).toContain('release notes draft');
  });

  it("carries pass 1's reply and the query results in the query pass's own per-turn message, with no instructions repeated", async () => {
    const { user, projectId } = seed();
    const firstText = marker({ say: '', actions: [{ type: 'query', what: 'task', task_id: 2 }] }, 'Let me check.');
    const secondText = marker({ say: 'Add search box is in review.', actions: [] });
    warmTurn
      .mockImplementationOnce(() => Promise.resolve({ text: firstText, cost: 0, sessionId: 'warm-1' }))
      .mockImplementationOnce(() => Promise.resolve({ text: secondText, cost: 0, sessionId: 'warm-2' }));

    await assistant.say(user, 'read me the search task', { project_id: projectId });

    const queryOpts = warmTurn.mock.calls[1][2] as { systemPrompt?: string; noMcp?: boolean };
    expect(queryOpts.noMcp).toBe(true);
    expect(queryOpts.systemPrompt).toContain('## How to behave');
    const queryPrompt = warmTurn.mock.calls[1][1] as string;
    expect(queryPrompt).not.toContain('## How to behave');
    expect(queryPrompt).toContain('[Snapshot now]');
    expect(queryPrompt).toContain('Result of query task');
    expect(queryPrompt).toContain('Now give the final reply');
  });
});

// The readiness wave (docs/voice-fix-plan.md) found a warm talk process being
// replaced after almost every turn: the system prompt used to carry the
// habits block, and habits.reinforce changes a lesson's confidence text
// (its "(certain: ...)" suffix) after a clean turn, so the very next turn's
// system prompt looked like a different brain to warm.warmTurn's own
// "replace when the configuration differs" check. A fresh CLI process every
// turn paid its ~2s spawn and lost the resumed session each time.
describe('the system prompt survives a changing habits block', () => {
  function seedLesson(userId: number, confidence: number): number {
    const now = nowIso();
    return insert('lessons', {
      project_id: null,
      tier: 'assistant',
      situation: 'says "back lock"',
      rule: 'they mean backlog',
      scope: JSON.stringify({ user_id: userId }),
      confidence,
      created_at: now,
      updated_at: now,
    });
  }

  it('never puts the habits block in the system prompt', async () => {
    const { user, projectId } = seed();
    seedLesson(user.id, 0.9);
    warmTurn.mockImplementationOnce(() =>
      Promise.resolve({ text: marker({ say: 'Moved it.', actions: [] }), cost: 0, sessionId: 'warm-1' }),
    );
    await assistant.say(user, 'move it to ready', { project_id: projectId });

    const opts = warmTurn.mock.calls[0][2] as { systemPrompt?: string };
    expect(opts.systemPrompt).not.toContain('What you have learned');
    expect(opts.systemPrompt).not.toContain('back lock');
  });

  it("sends warm.warmTurn the same system prompt turn over turn, even after a lesson's confidence changes", async () => {
    const { user, projectId } = seed();
    const lessonId = seedLesson(user.id, 0.79);

    warmTurn.mockImplementationOnce(() =>
      Promise.resolve({ text: marker({ say: 'Moved it.', actions: [] }), cost: 0, sessionId: 'warm-1' }),
    );
    await assistant.say(user, 'move it to ready', { project_id: projectId });
    const firstOpts = warmTurn.mock.calls[0][2] as { systemPrompt?: string };

    // Exactly what habits.reinforce does after a clean turn: nudge a lesson's
    // confidence up, which flips the "(certain: ...)" suffix on its line in
    // the habits block. Nothing about the user changed.
    update('lessons', lessonId, { confidence: 0.85 });

    warmTurn.mockImplementationOnce(() =>
      Promise.resolve({ text: marker({ say: 'Moved it again.', actions: [] }), cost: 0, sessionId: 'warm-1' }),
    );
    await assistant.say(user, 'move it to ready', { project_id: projectId });
    const secondOpts = warmTurn.mock.calls[1][2] as { systemPrompt?: string };

    // A real warm.warmTurn (warmClaude.test.ts) discards and respawns a key's
    // process the instant this string differs from the one it was spawned
    // with, so this is what "the talk process is reused across turns" comes
    // down to from assistant.ts's side.
    expect(secondOpts.systemPrompt).toBe(firstOpts.systemPrompt);
  });
});

// Step 6.1: while the desktop's wake word is armed, this user's warm processes
// must stay ready across an idle hour, not just the ordinary 30 minutes; the
// wake word going off again is what lets them go back to being reaped
// normally. Voice latency: there are now two processes per user, one per pass
// (talk, query), each on its own model - see docs/voice-fix-plan.md Phase 6
// and the talk/query model split above.
describe('keeping the desktop warm', () => {
  // Voice latency: both processes are plain brains now (docs/voice-fix-plan.md,
  // Findings B), so prewarm hands both a system prompt (the instructions that
  // used to ride on every first prompt) and noMcp (no other MCP server, no
  // thinking before the first word). userId 42 was never seeded, so the name
  // in the prompt falls back to "there" - the point here is only that the
  // instructions and the catalogue made it into the prompt at all.
  it('marks both keys keep-warm, with no tools of their own, and a plain-brain system prompt, on keep: true', () => {
    assistant.prewarm(42, true);
    expect(warmKeepWarm).toHaveBeenCalledWith(
      'assistant:42:talk',
      'haiku',
      [],
      expect.objectContaining({ noMcp: true, systemPrompt: expect.stringContaining('## How to behave') }),
    );
    expect(warmKeepWarm).toHaveBeenCalledWith(
      'assistant:42:query',
      'sonnet',
      [],
      expect.objectContaining({ noMcp: true, systemPrompt: expect.any(String) }),
    );
    expect(warmPrewarm).not.toHaveBeenCalled();
    // Neither key's per-turn prompt is meant to carry these any more - see the
    // "the talk and query models" describe block below for that assertion -
    // but the system prompt itself must never contain the snapshot or the
    // message, which are only known per turn.
    const opts = warmKeepWarm.mock.calls[0][3] as { systemPrompt: string };
    expect(opts.systemPrompt).not.toContain('## Snapshot of the app right now');
  });

  it('prewarms both keys without keeping them warm when no flag, or keep is false, is given', () => {
    assistant.prewarm(43);
    expect(warmPrewarm).toHaveBeenCalledWith(
      'assistant:43:talk',
      'haiku',
      [],
      expect.objectContaining({ noMcp: true }),
    );
    expect(warmPrewarm).toHaveBeenCalledWith(
      'assistant:43:query',
      'sonnet',
      [],
      expect.objectContaining({ noMcp: true }),
    );
    expect(warmKeepWarm).not.toHaveBeenCalled();
  });

  it('the talk and query models come from settings when set, defaulting to haiku and sonnet', () => {
    setSetting('assistant_talk_model', 'claude-haiku-4-5-20251001');
    setSetting('assistant_query_model', 'opus');
    assistant.prewarm(45);
    expect(warmPrewarm).toHaveBeenCalledWith(
      'assistant:45:talk',
      'claude-haiku-4-5-20251001',
      [],
      expect.objectContaining({ noMcp: true }),
    );
    expect(warmPrewarm).toHaveBeenCalledWith(
      'assistant:45:query',
      'opus',
      [],
      expect.objectContaining({ noMcp: true }),
    );
    setSetting('assistant_talk_model', '');
    setSetting('assistant_query_model', '');
  });

  it('releases both keys back to the ordinary idle rule', () => {
    assistant.releaseWarm(44);
    expect(warmReleaseWarm).toHaveBeenCalledWith('assistant:44:talk');
    expect(warmReleaseWarm).toHaveBeenCalledWith('assistant:44:query');
  });

  it("ends both of a user's warm processes when their session ends", () => {
    assistant.endSession(46);
    expect(warmEndWarm).toHaveBeenCalledWith('assistant:46:talk');
    expect(warmEndWarm).toHaveBeenCalledWith('assistant:46:query');
  });
});

// Step 6.1's other half: the panel needs to know whether a spoken request
// would answer fast or pay for a cold start, which is what the warm pool's
// per-key state (warmClaude.test.ts) rolls up into here.
describe('brainStatus', () => {
  it('reads each pass off its own key, and is ready only once the talk process is', () => {
    warmState.mockImplementation((key: string) => (key === 'assistant:50:talk' ? 'ready' : 'warming'));
    expect(assistant.brainStatus(50)).toEqual({ talk: 'ready', query: 'warming', ready: true });
    expect(warmState).toHaveBeenCalledWith('assistant:50:talk');
    expect(warmState).toHaveBeenCalledWith('assistant:50:query');
  });

  it('is not ready while the talk process is still warming, even if query is already ready', () => {
    warmState.mockImplementation((key: string) => (key === 'assistant:51:query' ? 'ready' : 'warming'));
    expect(assistant.brainStatus(51)).toEqual({ talk: 'warming', query: 'ready', ready: false });
  });

  it('reports cold plainly, with each user reading its own pair of keys', () => {
    expect(assistant.brainStatus(52)).toEqual({ talk: 'cold', query: 'cold', ready: false });
  });

  it('is always ready when an API key skips the warm CLI pool entirely, without asking the pool at all', () => {
    setSetting('anthropic_api_key', 'sk-ant-test');
    expect(assistant.brainStatus(53)).toEqual({ talk: 'ready', query: 'ready', ready: true });
    expect(warmState).not.toHaveBeenCalled();
    setSetting('anthropic_api_key', '');
  });
});

// Step 6.2: Friday must keep the promises it makes, or stop making them. The
// prompt has to name the exact three things it announces on its own and tell it
// to refuse any other standing instruction, or the "I'll let you know" habit
// (Findings G) has nothing stopping it from recurring.
describe('the proactive-announcement rule in the prompt', () => {
  it('names exactly the three things Friday announces on its own, and tells it to promise nothing else', async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: 'Okay.', actions: [] }) });
    await assistant.say(user, 'hello', { project_id: projectId });
    const prompt = String(runClaude.mock.calls[0][0].prompt);

    expect(prompt).toMatch(/announce exactly three things/);
    expect(prompt).toMatch(/a ticket they asked you to draft finishing/);
    expect(prompt).toMatch(/a run asking them a question/);
    expect(prompt).toMatch(/a run they started in this conversation ending/);
    expect(prompt).toMatch(/Promise nothing else/);
    expect(prompt).toMatch(/I cannot watch that, ask me again later/);
  });
});

// The talk and query passes are built-in agents an admin can re-point in
// Settings (services/builtinAgents.ts). Each choice, model and effort, has to
// reach every brain the CLI runs for that pass: the process kept warm, a warm
// turn, and the cold fallback.
describe('the models and efforts chosen in Settings', () => {
  beforeEach(() =>
    setSetting(
      'builtin_agents',
      JSON.stringify({
        assistant_talk: { model: 'opus', effort: 'high' },
        assistant_query: { model: 'fable', effort: 'medium' },
      }),
    ),
  );
  afterEach(() => run(`DELETE FROM settings WHERE key = 'builtin_agents'`));

  it('runs each cold pass as its own model and effort', async () => {
    const { user, projectId } = seed();
    reply({ resultText: marker({ say: '', actions: [{ type: 'query', what: 'task', task_id: 2 }] }) });
    reply({ resultText: marker({ say: 'Add search box is in review.', actions: [] }) });
    await assistant.say(user, 'read me the search task', { project_id: projectId });
    expect(runClaude).toHaveBeenCalledTimes(2);
    expect(runClaude.mock.calls[0][0]).toMatchObject({ model: 'opus', effort: 'high' });
    expect(runClaude.mock.calls[1][0]).toMatchObject({ model: 'fable', effort: 'medium' });
  });

  it('keeps each process warm as its own choice, and asks each warm turn for it', async () => {
    assistant.prewarm(46, true);
    expect(warmKeepWarm).toHaveBeenCalledWith(
      'assistant:46:talk',
      'opus',
      [],
      expect.objectContaining({ effort: 'high', noMcp: true }),
    );
    expect(warmKeepWarm).toHaveBeenCalledWith(
      'assistant:46:query',
      'fable',
      [],
      expect.objectContaining({ effort: 'medium', noMcp: true }),
    );

    const { user, projectId } = seed();
    const firstText = marker({ say: '', actions: [{ type: 'query', what: 'task', task_id: 2 }] }, 'Let me check.');
    const secondText = marker({ say: 'Add search box is in review.', actions: [] });
    warmTurn
      .mockImplementationOnce(() => Promise.resolve({ text: firstText, cost: 0, sessionId: 'warm-1' }))
      .mockImplementationOnce(() => Promise.resolve({ text: secondText, cost: 0, sessionId: 'warm-2' }));
    await assistant.say(user, 'read me the search task', { project_id: projectId });
    expect(runClaude).not.toHaveBeenCalled();
    expect(warmTurn.mock.calls[0][2]).toMatchObject({ model: 'opus', effort: 'high' });
    expect(warmTurn.mock.calls[1][2]).toMatchObject({ model: 'fable', effort: 'medium' });
  });

  it('still honours the older talk and query settings when nothing newer was chosen', async () => {
    run(`DELETE FROM settings WHERE key = 'builtin_agents'`);
    setSetting('assistant_talk_model', 'claude-haiku-4-5-20251001');
    try {
      const { user, projectId } = seed();
      reply({ resultText: marker({ say: 'Moved it.', actions: [] }) });
      await assistant.say(user, 'move it to ready', { project_id: projectId });
      expect(runClaude.mock.calls[0][0]).toMatchObject({ model: 'claude-haiku-4-5-20251001', effort: '' });
    } finally {
      setSetting('assistant_talk_model', '');
    }
  });
});

describe('handing a goal to the operator', () => {
  const driverCalls: { kind: 'start' | 'resume'; text: string }[] = [];
  const pending = () => ({ pid: 4242, promise: new Promise<never>(() => {}), cancel: vi.fn() });
  // A first segment a test can end, the way the process ending its turn does.
  let endFirstSegment: () => void = () => {};

  beforeEach(() => {
    driverCalls.length = 0;
    for (const t of ['tool_confirmations', 'tool_executions', 'assistant_jobs']) run(`DELETE FROM ${t}`);
    jobs._handles().clear();
    setHost(new FakeHost());
    jobs.setDriver({
      start: (_job, prompt) => {
        driverCalls.push({ kind: 'start', text: prompt });
        const promise = new Promise<{ ok: boolean }>(resolve => {
          endFirstSegment = () => resolve({ ok: true });
        });
        return { pid: 4242, promise, cancel: vi.fn() };
      },
      resume: (_job, message) => {
        driverCalls.push({ kind: 'resume', text: message });
        return pending();
      },
    });
  });
  afterEach(() => {
    jobs.setDriver(null);
    jobs._handles().clear();
    setHost(new NullHost());
  });

  const jobRow = (id: number) =>
    one<{ status: string; goal: string; session_id: number | null; user_id: number; project_id: number | null }>(
      'SELECT status, goal, session_id, user_id, project_id FROM assistant_jobs WHERE id = ?',
      id,
    )!;

  it('operate starts a job for the user with the goal and the session, and the turn carries job_id', async () => {
    const { user, projectId } = seed();
    reply({
      resultText: marker({ say: 'On it.', actions: [{ type: 'operate', goal: 'open Notepad and type hello' }] }),
    });
    const r = await assistant.say(user, 'open notepad and type hello', { project_id: projectId });
    const a = r.actions.find(x => x.type === 'operate')!;
    expect(a.ok).toBe(true);
    expect(a.label).toBe('Working on it: open Notepad and type hello');
    expect(a.job_id).toBeGreaterThan(0);
    expect(r.job_id).toBe(a.job_id);
    expect(jobRow(a.job_id!)).toEqual({
      status: 'running',
      goal: 'open Notepad and type hello',
      session_id: r.session_id,
      user_id: user.id,
      project_id: projectId,
    });
    expect(driverCalls.map(c => c.kind)).toEqual(['start']);
  });

  it('operate while a job runs fails with the 409 message and says so', async () => {
    const { user } = seed();
    makeJob(user.id, { status: 'running' });
    reply({ resultText: marker({ say: 'On it.', actions: [{ type: 'operate', goal: 'clean the desktop' }] }) });
    const r = await assistant.say(user, 'clean the desktop', {});
    expect(r.actions[0]).toMatchObject({ type: 'operate', ok: false, detail: 'a job is already running' });
    expect(r.say).toContain('a job is already running');
    expect(r.job_id).toBeUndefined();
  });

  describe('a job that is waiting', () => {
    async function waiting(userId: number) {
      const job = jobs.startJob({ id: userId, name: 'Jwal' }, 'delete the old logs');
      const conf = jobs.requestConfirmation(job.id, 'files.delete', { path: 'C:/logs' }, 'delete C:/logs');
      // The parking turn has ended, so an answer resumes at once.
      endFirstSegment();
      await new Promise(r => setImmediate(r));
      // Anything an earlier test left running may have landed meanwhile; this test reads only its own calls.
      runClaude.mockClear();
      return { job, conf };
    }

    it('shows the confirmation in the snapshot, and confirm_action resumes through the driver', async () => {
      const { user } = seed();
      const { job, conf } = await waiting(user.id);
      reply({
        resultText: marker({ say: 'Going ahead.', actions: [{ type: 'confirm_action', confirmation_id: conf.id }] }),
      });
      const r = await assistant.say(user, 'yes do it', {});
      const prompt = runClaude.mock.calls[0][0].prompt as string;
      expect(prompt).toContain(
        `Jobs: job #${job.id} is waiting for Jwal's answer. Confirmation #${conf.id}: delete C:/logs. A plain yes means confirm_action, a no means deny_action.`,
      );
      expect(r.actions[0]).toMatchObject({
        type: 'confirm_action',
        ok: true,
        label: 'Allowed: delete C:/logs',
        job_id: job.id,
      });
      expect(jobRow(job.id).status).toBe('running');
      expect(driverCalls.at(-1)).toMatchObject({ kind: 'resume' });
      expect(driverCalls.at(-1)!.text).toContain('Confirmed');
    });

    it('deny_action reports Denied and resumes the job with the refusal', async () => {
      const { user } = seed();
      const { job, conf } = await waiting(user.id);
      reply({
        resultText: marker({ say: 'Leaving it.', actions: [{ type: 'deny_action', confirmation_id: conf.id }] }),
      });
      const r = await assistant.say(user, 'no leave it', {});
      expect(r.actions[0]).toMatchObject({ type: 'deny_action', ok: true, label: 'Denied: delete C:/logs' });
      expect(driverCalls.at(-1)!.text).toContain('Denied');
      expect(jobRow(job.id).status).toBe('running');
    });

    it('confirm_action with no waiting job is a failed action', async () => {
      const { user } = seed();
      reply({ resultText: marker({ say: 'Okay.', actions: [{ type: 'confirm_action', confirmation_id: 1 }] }) });
      const r = await assistant.say(user, 'yes', {});
      expect(r.actions[0]).toMatchObject({ ok: false, detail: 'no job is waiting' });
    });
  });

  it('stop_job stops the active job, and fails when none is running', async () => {
    const { user } = seed();
    const job = jobs.startJob({ id: user.id, name: 'Jwal' }, 'sort my downloads');
    reply({ resultText: marker({ say: 'Stopped.', actions: [{ type: 'stop_job' }] }) });
    const r = await assistant.say(user, 'stop', {});
    expect(r.actions[0]).toMatchObject({ type: 'stop_job', ok: true, label: 'Stopped the job.', job_id: job.id });
    expect(jobRow(job.id).status).toBe('stopped');
    reply({ resultText: marker({ say: 'Stopped.', actions: [{ type: 'stop_job' }] }) });
    const again = await assistant.say(user, 'stop', {});
    expect(again.actions[0]).toMatchObject({ ok: false, detail: 'no job is running' });
  });

  it('the snapshot describes a running job with its last step, and the last finished job otherwise', async () => {
    const { user } = seed();
    const job = jobs.startJob({ id: user.id, name: 'Jwal' }, 'sort my downloads');
    const tool = { name: 'ui.click', risk: 'low' } as AnyTool;
    const x = audit.begin(job.id, tool, {}, { kind: 'allow' });
    audit.end(x, { ok: true, output: 'clicked Save', durationMs: 5 });
    reply({ resultText: marker({ say: 'Still on it.', actions: [] }) });
    await assistant.say(user, 'how is it going', {});
    expect(runClaude.mock.calls[0][0].prompt).toContain(
      `Jobs: job #${job.id} is running: "sort my downloads". Last step: ui.click: clicked Save.`,
    );
    jobs.stopJob(job.id);
    reply({ resultText: marker({ say: 'It was stopped.', actions: [] }) });
    await assistant.say(user, 'and now', {});
    expect(runClaude.mock.calls.at(-1)![0].prompt).toContain(`Jobs: last job #${job.id} stopped:`);
  });

  it('query jobs and query job render the job lines, the steps and a pending confirmation', async () => {
    const { user } = seed();
    const done = makeJob(user.id, { status: 'done', goal: 'rename the files' });
    update('assistant_jobs', done.id, { summary: 'Renamed 3 files.' });
    const job = jobs.startJob({ id: user.id, name: 'Jwal' }, 'delete the old logs');
    const tool = { name: 'files.delete', risk: 'high' } as AnyTool;
    const x = audit.begin(job.id, tool, { path: 'C:/logs' }, { kind: 'confirm', summary: 'delete C:/logs' });
    audit.end(x, { ok: false, output: 'access denied', durationMs: 3 });
    const conf = jobs.requestConfirmation(job.id, 'files.delete', { path: 'C:/logs' }, 'delete C:/logs');

    reply({ resultText: marker({ say: '', actions: [{ type: 'query', what: 'jobs' }] }) });
    reply({ resultText: marker({ say: 'Two jobs.', actions: [] }) });
    await assistant.say(user, 'what did you do', {});
    const jobsResult = runClaude.mock.calls[1][0].prompt as string;
    expect(jobsResult).toContain(`#${job.id} [waiting] delete the old logs - (no summary yet)`);
    expect(jobsResult).toContain(`#${done.id} [done] rename the files - Renamed 3 files.`);

    reply({ resultText: marker({ say: '', actions: [{ type: 'query', what: 'job', job_id: job.id }] }) });
    reply({ resultText: marker({ say: 'It is waiting.', actions: [] }) });
    await assistant.say(user, 'how did that go', {});
    const detail = runClaude.mock.calls[3][0].prompt as string;
    expect(detail).toMatch(/\d{4}-\d\d-\d\dT\S+ files\.delete confirm failed: access denied/);
    expect(detail).toContain(`Waiting for an answer - confirmation #${conf.id}: delete C:/logs`);
  });

  it('with no operator host the snapshot says the machine cannot be operated', async () => {
    setHost(new NullHost());
    const { user } = seed();
    reply({ resultText: marker({ say: 'Okay.', actions: [] }) });
    await assistant.say(user, 'open notepad', {});
    expect(runClaude.mock.calls[0][0].prompt).toContain(
      'Jobs: this machine cannot be operated from here (no operator host); do not offer to operate.',
    );
  });
});

describe('the Jobs line for a member', () => {
  it('says only an owner or admin can operate, so the brain does not offer it', async () => {
    setHost(new FakeHost());
    const { user } = seed();
    reply({ resultText: marker({ say: 'Okay.', actions: [] }) });
    await assistant.say({ ...user, role: 'member' }, 'open notepad', {});
    expect(runClaude.mock.calls[0][0].prompt).toContain(
      'Jobs: this machine can only be operated by an owner or admin, and this person is neither; do not offer to operate.',
    );
  });
});

describe('what the assistant remembers', () => {
  const memories = async () => await import('./assistantMemory.js');

  beforeEach(() => run('DELETE FROM assistant_memories'));

  it('puts the memories that match what was said into the turn prompt', async () => {
    const { user } = seed();
    const m = (await memories()).remember(user.id, 'The invoices live in the D drive Finance folder');
    reply({ resultText: marker({ say: 'On the D drive.', actions: [] }) });
    await assistant.say(user, 'where are the invoices', {});
    const prompt = runClaude.mock.calls[0][0].prompt as string;
    expect(prompt).toContain('## What you remember about Jwal');
    expect(prompt).toContain(`[M${m.id}] (fact) The invoices live in the D drive Finance folder`);
    expect(prompt).toContain('use query memory with tier "assistant"');
    expect(
      one<{ times_used: number }>('SELECT times_used FROM assistant_memories WHERE id = ?', m.id)?.times_used,
    ).toBe(1);
  });

  it('remember and forget actions write and retire a memory', async () => {
    const { user } = seed();
    reply({
      resultText: marker({
        say: 'Noted.',
        actions: [{ type: 'remember', text: 'My accountant is Priya', kind: 'relationship' }],
      }),
    });
    const r = await assistant.say(user, 'remember that my accountant is Priya', {});
    expect(r.actions[0]).toMatchObject({ type: 'remember', ok: true, label: 'Remembered: My accountant is Priya' });
    const mine = (await memories()).list(user.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: 'relationship', source: 'human' });

    reply({ resultText: marker({ say: 'Gone.', actions: [{ type: 'forget', memory_id: mine[0].id }] }) });
    const f = await assistant.say(user, 'forget that', {});
    expect(f.actions[0]).toMatchObject({ type: 'forget', ok: true, label: 'Forgot that.' });
    expect((await memories()).list(user.id)).toHaveLength(0);
  });

  it('query memory with tier assistant lists the memories and the habit lessons', async () => {
    const { user } = seed();
    const m = (await memories()).remember(user.id, 'Prefers short answers', 'preference');
    reply({ resultText: marker({ say: '', actions: [{ type: 'query', what: 'memory', tier: 'assistant' }] }) });
    reply({ resultText: marker({ say: 'You like short answers.', actions: [] }) });
    await assistant.say(user, 'what do you remember about me', {});
    const result = runClaude.mock.calls[1][0].prompt as string;
    expect(result).toContain('### What I remember');
    expect(result).toContain(`[M${m.id}] (preference) Prefers short answers`);
    expect(result).toContain('### What I have learned about how you speak');
  });

  it('endSession hands the conversation to the memory keeper', async () => {
    const mod = await memories();
    const form = vi.spyOn(mod, 'form').mockResolvedValue([]);
    const { user } = seed();
    reply({ resultText: marker({ say: 'Hi.', actions: [] }) });
    await assistant.say(user, 'my sister is called Asha', {});
    assistant.endSession(user.id);
    expect(form).toHaveBeenCalledTimes(1);
    const [who, input] = form.mock.calls[0];
    expect(who).toEqual({ id: user.id, name: 'Jwal' });
    expect(input.source).toBe('turn');
    expect(input.transcript).toContain('user: my sister is called Asha');
    form.mockRestore();
  });
});

describe('what the assistant tracks as goals', () => {
  const goalsMod = async () => await import('./goals.js');

  beforeEach(() => run('DELETE FROM assistant_goals'));

  it('set_goal, update_goal and finish_goal write, change and finish a goal', async () => {
    const { user } = seed();
    reply({
      resultText: marker({
        say: 'Tracking it.',
        actions: [
          {
            type: 'set_goal',
            title: 'Ship invoices',
            priority: 1,
            deadline: '2026-11-01',
            next_action: 'write the migration',
          },
        ],
      }),
    });
    const r = await assistant.say(user, 'I want to ship invoices', {});
    expect(r.actions[0]).toMatchObject({ type: 'set_goal', ok: true, label: 'Goal set: Ship invoices' });
    const g = (await goalsMod()).list(user.id)[0];
    expect(g).toMatchObject({ priority: 1, deadline: '2026-11-01', next_action: 'write the migration' });

    reply({
      resultText: marker({
        say: 'Noted.',
        actions: [{ type: 'update_goal', goal_id: g.id, next_action: 'run it', status: 'paused', priority: 3 }],
      }),
    });
    const u = await assistant.say(user, 'next run it', {});
    expect(u.actions[0]).toMatchObject({ type: 'update_goal', ok: true, label: `Goal #${g.id} updated` });
    expect((await goalsMod()).list(user.id)[0]).toMatchObject({ next_action: 'run it', status: 'paused', priority: 3 });

    reply({ resultText: marker({ say: 'Done.', actions: [{ type: 'finish_goal', goal_id: g.id }] }) });
    const f = await assistant.say(user, 'that is done', {});
    expect(f.actions[0]).toMatchObject({ type: 'finish_goal', ok: true, label: `Goal #${g.id} done` });
    expect((await goalsMod()).list(user.id, true)[0].status).toBe('done');
  });

  it('fails a finish_goal for a goal that is not theirs', async () => {
    const { user } = seed();
    const other = seed().user;
    const g = (await goalsMod()).create(other.id, { title: 'Theirs' });
    reply({ resultText: marker({ say: 'Ok.', actions: [{ type: 'finish_goal', goal_id: g.id }] }) });
    const r = await assistant.say(user, 'finish it', {});
    expect(r.actions[0]).toMatchObject({ type: 'finish_goal', ok: false });
    expect((await goalsMod()).list(other.id)).toHaveLength(1);
  });

  it('puts a Goals line in the snapshot only when there are active goals', async () => {
    const { user } = seed();
    reply({ resultText: marker({ say: 'Hi.', actions: [] }) });
    await assistant.say(user, 'hello', {});
    expect(runClaude.mock.calls[0][0].prompt).not.toContain('Goals: ');
    const g = (await goalsMod()).create(user.id, { title: 'Ship invoices', priority: 1, next_action: 'migrate' });
    reply({ resultText: marker({ say: 'Hi.', actions: [] }) });
    await assistant.say(user, 'hello again', {});
    const prompt = runClaude.mock.calls.at(-1)![0].prompt as string;
    expect(prompt).toContain(`Goals: #${g.id} [P1] Ship invoices - next: migrate`);
  });

  it('query goals lists every goal with its status, done ones included', async () => {
    const { user } = seed();
    const mod = await goalsMod();
    const a = mod.create(user.id, { title: 'Ship invoices' });
    const b = mod.finish(user.id, mod.create(user.id, { title: 'Old thing' }).id);
    reply({ resultText: marker({ say: '', actions: [{ type: 'query', what: 'goals' }] }) });
    reply({ resultText: marker({ say: 'Two goals.', actions: [] }) });
    await assistant.say(user, 'what are my goals', {});
    const result = runClaude.mock.calls[1][0].prompt as string;
    expect(result).toContain(`#${a.id} [active] [P2] Ship invoices`);
    expect(result).toContain(`#${b.id} [done] [P2] Old thing`);
  });
});

describe('skill proposals', () => {
  const skillsMod = async () => await import('./skills.js');

  // A brand-new proposal on a skill row at version 0.
  async function propose(userId: number, name: string) {
    const now = nowIso();
    const skillId = insert('skills', {
      user_id: userId,
      name,
      description: 'd',
      body: '',
      version: 0,
      created_at: now,
      updated_at: now,
    });
    const versionId = insert('skill_versions', { skill_id: skillId, version: 1, body: '1. Do it.', created_at: now });
    return { skillId, versionId };
  }

  beforeEach(() => {
    run('DELETE FROM skill_versions');
    run('DELETE FROM skills');
  });

  it('accept_skill keeps the proposal and reject_skill drops it', async () => {
    const { user } = seed();
    const a = await propose(user.id, 'Rename files');
    reply({
      resultText: marker({ say: 'Remembered.', actions: [{ type: 'accept_skill', version_id: a.versionId }] }),
    });
    const r = await assistant.say(user, 'yes, remember how to do that', {});
    expect(r.actions[0]).toMatchObject({ type: 'accept_skill', ok: true, label: 'Learned: Rename files' });
    expect((await skillsMod()).list(user.id).map(s => s.name)).toEqual(['Rename files']);

    const b = await propose(user.id, 'Send mail');
    reply({
      resultText: marker({ say: 'Dropped.', actions: [{ type: 'reject_skill', version_id: b.versionId }] }),
    });
    const d = await assistant.say(user, 'no', {});
    expect(d.actions[0]).toMatchObject({ type: 'reject_skill', ok: true, label: 'Dropped that procedure.' });
    expect((await skillsMod()).proposals(user.id)).toEqual([]);
  });

  it('fails an accept_skill for a version that is not theirs', async () => {
    const { user } = seed();
    const other = seed().user;
    const p = await propose(other.id, 'Theirs');
    reply({ resultText: marker({ say: 'Ok.', actions: [{ type: 'accept_skill', version_id: p.versionId }] }) });
    const r = await assistant.say(user, 'yes', {});
    expect(r.actions[0]).toMatchObject({ type: 'accept_skill', ok: false });
    expect((await skillsMod()).proposals(other.id)).toHaveLength(1);
  });

  it('puts a Skill proposals line in the snapshot only when there are proposals', async () => {
    const { user } = seed();
    reply({ resultText: marker({ say: 'Hi.', actions: [] }) });
    await assistant.say(user, 'hello', {});
    expect(runClaude.mock.calls[0][0].prompt).not.toContain('Skill proposals: ');
    const p = await propose(user.id, 'Rename files');
    reply({ resultText: marker({ say: 'Hi.', actions: [] }) });
    await assistant.say(user, 'hello again', {});
    const prompt = runClaude.mock.calls.at(-1)![0].prompt as string;
    expect(prompt).toContain(`Skill proposals: #${p.versionId} "Rename files" (new)`);
    expect(runClaude.mock.calls[0][0].prompt).toContain('"yes, remember how to do that" is accept_skill');
  });

  it('names a revision by its skill in the snapshot line', async () => {
    const { user } = seed();
    const p = await propose(user.id, 'Rename files');
    (await skillsMod()).accept(user.id, p.versionId);
    const v2 = insert('skill_versions', { skill_id: p.skillId, version: 2, body: '1. New.', created_at: nowIso() });
    reply({ resultText: marker({ say: 'Hi.', actions: [] }) });
    await assistant.say(user, 'hello', {});
    const prompt = runClaude.mock.calls.at(-1)![0].prompt as string;
    expect(prompt).toContain(`Skill proposals: #${v2} "Rename files" (revision of skill #${p.skillId})`);
  });

  it('query skills lists them with version and counters', async () => {
    const { user } = seed();
    const p = await propose(user.id, 'Rename files');
    (await skillsMod()).accept(user.id, p.versionId);
    (await skillsMod()).used(user.id, [p.skillId], 'done');
    reply({ resultText: marker({ say: '', actions: [{ type: 'query', what: 'skills' }] }) });
    reply({ resultText: marker({ say: 'One.', actions: [] }) });
    await assistant.say(user, 'what have you learned', {});
    const result = runClaude.mock.calls[1][0].prompt as string;
    expect(result).toContain(`#${p.skillId} [active] Rename files (v1, used 1, succeeded 1, failed 0) - d`);
  });

  it('query skills caps at 30 rows with a +N more line and trims long descriptions', async () => {
    const { user } = seed();
    const now = nowIso();
    for (let i = 0; i < 32; i++)
      insert('skills', {
        user_id: user.id,
        name: `Skill ${i}`,
        description: i === 0 ? 'z'.repeat(400) : 'd',
        body: 'b',
        created_at: now,
        updated_at: now,
      });
    reply({ resultText: marker({ say: '', actions: [{ type: 'query', what: 'skills' }] }) });
    reply({ resultText: marker({ say: 'Lots.', actions: [] }) });
    await assistant.say(user, 'what have you learned', {});
    const result = runClaude.mock.calls[1][0].prompt as string;
    expect(result).toContain('+2 more');
    expect(result).not.toContain('z'.repeat(200));
    expect(result.match(/\] Skill \d+ \(v1/g)).toHaveLength(30);
  });
});
