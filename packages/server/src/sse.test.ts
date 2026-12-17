import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import type { SseMessage, User } from '@friday/shared';
import { run as dbRun } from './db.js';
import { bus, closeAll, emitState, sseHandler } from './sse.js';
import { joinProject, makeProject, makeUser as makeUserFixture } from './test/fixtures.js';

// The shared builder types `role` as a plain string; sseHandler (and this file's own
// fake-request helpers) type req.user as the shared `User`, whose role is a literal
// union, so the fixture's result is narrowed back to that at the one boundary that needs it.
function makeUser(role: 'owner' | 'admin' | 'member'): User {
  return makeUserFixture({ role }) as User;
}

// A connection stands in for one open EventSource: the handler only ever calls
// writeHead/write/end on the response and registers a 'close' listener on the
// request, so a plain object is the whole contract.
interface FakeConn {
  messages: () => SseMessage[];
  raw: string[];
  ended: boolean;
  close: () => void;
}

function connect(user?: User): FakeConn {
  const raw: string[] = [];
  const conn = {
    raw,
    ended: false,
    messages: () =>
      raw.filter(w => w.startsWith('data: ')).map(w => JSON.parse(w.slice('data: '.length)) as SseMessage),
    close: () => {},
  } as FakeConn;
  let onClose: (() => void) | null = null;
  const req = {
    user,
    on: (event: string, cb: () => void) => {
      if (event === 'close') onClose = cb;
    },
  } as unknown as Request;
  const res = {
    writeHead: () => res,
    write: (chunk: string) => {
      raw.push(chunk);
      return true;
    },
    end: () => {
      conn.ended = true;
    },
  } as unknown as Response;
  sseHandler(req, res);
  conn.close = () => onClose?.();
  return conn;
}

const open: FakeConn[] = [];
const openFor = (user?: User): FakeConn => {
  const c = connect(user);
  open.push(c);
  return c;
};

// The coalescing window, plus the flush it schedules.
const settle = () => vi.advanceTimersByTime(200);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const c of open) c.close();
  open.length = 0;
  vi.useRealTimers();
});

// ---------- delivery by project membership ----------

describe('sse delivery', () => {
  it('sends an activity event only to connections whose user can see its project', () => {
    const owner = makeUser('owner');
    const member = makeUser('member');
    const outsider = makeUser('member');
    const projectA = makeProject({ owner: owner.id }).id;
    const projectB = makeProject({ owner: owner.id }).id;
    joinProject(projectA, member.id);
    joinProject(projectB, outsider.id);

    const ownerConn = openFor(owner);
    const memberConn = openFor(member);
    const outsiderConn = openFor(outsider);

    bus.emit('run_event', { run_id: 1, task_id: 2, project_id: projectA, event: { type: 'text', text: 'hi' } });

    expect(ownerConn.messages()).toHaveLength(1);
    expect(memberConn.messages()).toEqual([
      { type: 'run_event', run_id: 1, task_id: 2, project_id: projectA, event: { type: 'text', text: 'hi' } },
    ]);
    // The outsider is a member of another project, so nothing about A reaches them.
    expect(outsiderConn.messages()).toEqual([]);
  });

  it('filters chat, plan and draft events by the same rule', () => {
    const member = makeUser('member');
    const owner = makeUser('owner');
    const mine = makeProject({ owner: owner.id }).id;
    const theirs = makeProject({ owner: owner.id }).id;
    joinProject(mine, member.id);

    const conn = openFor(member);

    bus.emit('chat_event', { session_id: 1, project_id: mine, event: { type: 'tool' } });
    bus.emit('chat_event', { session_id: 2, project_id: theirs, event: { type: 'tool' } });
    bus.emit('plan_event', { session_id: 3, project_id: theirs, event: { type: 'tool' } });
    bus.emit('draft_event', { draft_id: 4, project_id: theirs, event: { type: 'tool' } });
    bus.emit('draft_event', { draft_id: 5, project_id: mine, event: { type: 'tool' } });

    expect(conn.messages().map(m => m.type)).toEqual(['chat_event', 'draft_event']);
  });

  it('sends a job_event only to the job owner, not to an instance admin or a guest', () => {
    const a = makeUser('member');
    const b = makeUser('member');
    const admin = makeUser('admin');
    const connA = openFor(a);
    const connB = openFor(b);
    const connAdmin = openFor(admin);
    const anonymous = openFor(undefined);

    bus.emit('job_event', { job_id: 1, user_id: a.id, event: { type: 'status', status: 'running' } });

    expect(connA.messages()).toEqual([
      { type: 'job_event', job_id: 1, user_id: a.id, event: { type: 'status', status: 'running' } },
    ]);
    expect(connB.messages()).toEqual([]);
    expect(connAdmin.messages()).toEqual([]);
    expect(anonymous.messages()).toEqual([]);
  });

  it('answers membership from a per-connection cache instead of the database on every event', () => {
    const owner = makeUser('owner');
    const member = makeUser('member');
    const projectId = makeProject({ owner: owner.id }).id;
    joinProject(projectId, member.id);

    const conn = openFor(member);
    for (let i = 0; i < 5; i++) {
      bus.emit('run_event', { run_id: i, task_id: 1, project_id: projectId, event: { type: 'text' } });
    }
    expect(conn.messages()).toHaveLength(5);

    // The membership row goes away, but the cached answer stands until it expires,
    // which is what keeps a busy run off the database.
    dbRun('DELETE FROM project_members WHERE project_id = ? AND user_id = ?', projectId, member.id);
    bus.emit('run_event', { run_id: 9, task_id: 1, project_id: projectId, event: { type: 'text' } });
    expect(conn.messages()).toHaveLength(6);

    vi.advanceTimersByTime(16_000);
    bus.emit('run_event', { run_id: 10, task_id: 1, project_id: projectId, event: { type: 'text' } });
    expect(conn.messages()).toHaveLength(6);
  });
});

// ---------- scoped state ----------

describe('sse state coalescing', () => {
  it('coalesces per scope, so a burst on one project leaves another project alone', () => {
    const owner = makeUser('owner');
    const projectA = makeProject({ owner: owner.id }).id;
    const projectB = makeProject({ owner: owner.id }).id;
    const conn = openFor(owner);

    emitState({ project_id: projectA });
    emitState({ project_id: projectA, task_id: 7 });
    emitState({ project_id: projectA });
    emitState({ project_id: projectB });
    settle();

    expect(conn.messages()).toEqual([
      { type: 'state', scope: { project_id: projectA } },
      { type: 'state', scope: { project_id: projectA, task_id: 7 } },
      { type: 'state', scope: { project_id: projectB } },
    ]);
  });

  it('collapses a window that also holds an unscoped event into one unscoped event', () => {
    const owner = makeUser('owner');
    const projectId = makeProject({ owner: owner.id }).id;
    const conn = openFor(owner);

    emitState({ project_id: projectId });
    emitState();
    emitState({ project_id: projectId, task_id: 3 });
    settle();

    expect(conn.messages()).toEqual([{ type: 'state' }]);
  });

  it('sends a project-scoped state event only to that project members, unscoped ones to everyone', () => {
    const owner = makeUser('owner');
    const outsider = makeUser('member');
    const projectId = makeProject({ owner: owner.id }).id;
    const ownerConn = openFor(owner);
    const outsiderConn = openFor(outsider);

    emitState({ project_id: projectId });
    settle();
    expect(ownerConn.messages()).toEqual([{ type: 'state', scope: { project_id: projectId } }]);
    expect(outsiderConn.messages()).toEqual([]);

    emitState();
    settle();
    expect(outsiderConn.messages()).toEqual([{ type: 'state' }]);
  });

  it('treats an empty scope as no scope at all', () => {
    const outsider = makeUser('member');
    const conn = openFor(outsider);

    emitState({});
    settle();

    expect(conn.messages()).toEqual([{ type: 'state' }]);
  });
});

// ---------- shutdown ----------

describe('closeAll', () => {
  it('ends every open stream', () => {
    const owner = makeUser('owner');
    const a = openFor(owner);
    const b = openFor(owner);

    closeAll();

    expect(a.ended).toBe(true);
    expect(b.ended).toBe(true);

    // The streams are gone, so nothing more is written to them.
    a.close();
    b.close();
    const before = a.raw.length;
    emitState();
    settle();
    expect(a.raw.length).toBe(before);
  });
});
