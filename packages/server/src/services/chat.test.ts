import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { insert, one, run } from '../db.js';
import { CHATS_DIR, PROJECTS_DIR } from '../env.js';
import { nowIso } from '../util.js';
import type { ClaudeResult } from './claude.js';
import * as docs from './docs.js';

const runClaude = vi.fn();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

const chat = await import('./chat.js');

let seq = 0;

// A chat runs in the project folder, so seeding one has to create that folder too.
function seedProject(): { projectId: number; projectDir: string; repoPath: string; userId: number } {
  const now = nowIso();
  const dir = `proj-${++seq}`;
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
  const userId = insert('users', {
    email: `u${seq}@example.com`,
    name: 'User',
    password_hash: null,
    role: 'owner',
    avatar_color: '#000',
    created_at: now,
  });
  return { projectId, projectDir, repoPath, userId };
}

function mockTurn(result: Partial<ClaudeResult>) {
  const cancel = vi.fn();
  runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: true, ...result }), cancel });
  return cancel;
}

// A turn whose handle looks live (send + interrupt), matching what an
// interactive runClaude() call returns, and whose result the caller controls
// so a message can be sent or a redirect issued while it is still running.
function mockLiveTurn() {
  const send = vi.fn(() => true);
  const interrupt = vi.fn(() => true);
  let resolve!: (r: ClaudeResult) => void;
  const promise = new Promise<ClaudeResult>(r => {
    resolve = r;
  });
  runClaude.mockReturnValueOnce({ promise, cancel: vi.fn(), send, interrupt });
  return { send, interrupt, resolve };
}

async function flush() {
  await new Promise(r => setTimeout(r, 0));
  await new Promise(r => setTimeout(r, 0));
}

beforeEach(() => {
  runClaude.mockReset();
  // Some cases leave a turn deliberately un-settled; the queue behind it must not
  // leak into the next test, where boot recovery would pick it up.
  run('DELETE FROM chat_queue');
});

describe('createSession', () => {
  it('404s on a project that does not exist', () => {
    expect(() => chat.createSession(999999, 1, {})).toThrow(/project not found/);
  });

  it('falls back to defaults for an unknown model/permission_mode and names untitled chats "New chat"', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, { model: 'not-a-model', permission_mode: 'not-a-mode' });
    expect(session.model).toBe('sonnet');
    expect(session.permission_mode).toBe('default');
    expect(session.name).toBe('New chat');
    expect(session.status).toBe('idle');
  });

  it('trims and truncates a provided name', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, { name: `  ${'x'.repeat(80)}  ` });
    expect(session.name).toHaveLength(60);
    expect(session.name.startsWith(' ')).toBe(false);
  });

  it('never exposes claude_session_id or created_by', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 42, {});
    expect(session).not.toHaveProperty('claude_session_id');
    expect(session).not.toHaveProperty('created_by');
  });
});

describe('getSessionOrThrow', () => {
  it('404s on a missing session', () => {
    expect(() => chat.getSessionOrThrow(999999)).toThrow(/not found/);
  });
});

describe('updateSession', () => {
  it('rejects changes while a reply is running', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    mockTurn({ ok: true, resultText: 'hi', sessionId: 'sess-1', costUsd: 0 });
    chat.sendMessage(session.id, 'hello');
    expect(() => chat.updateSession(session.id, { name: 'renamed' })).toThrow(/busy|running|progress/);
  });

  it('rejects an empty name and an unknown model', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    expect(() => chat.updateSession(session.id, { name: '   ' })).toThrow(/name is required/);
    expect(() => chat.updateSession(session.id, { model: 'bogus' })).toThrow(/unknown model/);
    expect(() => chat.updateSession(session.id, { permission_mode: 'bogus' })).toThrow(/unknown permission mode/);
  });

  it('applies a valid patch', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    chat.updateSession(session.id, { name: 'renamed', model: 'opus', permission_mode: 'plan' });
    const detail = chat.getSessionDetail(session.id);
    expect(detail.session.name).toBe('renamed');
    expect(detail.session.model).toBe('opus');
    expect(detail.session.permission_mode).toBe('plan');
  });
});

describe('sendMessage', () => {
  it('rejects an empty message', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    expect(() => chat.sendMessage(session.id, '   ')).toThrow(/empty/);
  });

  it('queues a second message instead of rejecting it while one is running', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    // A turn that never settles, so the queue can be inspected mid-flight.
    runClaude.mockReturnValueOnce({ promise: new Promise<ClaudeResult>(() => {}), cancel: vi.fn() });
    expect(chat.sendMessage(session.id, 'first')).toEqual({ queued: false });
    expect(chat.sendMessage(session.id, 'second')).toEqual({ queued: true });

    const detail = chat.getSessionDetail(session.id);
    // The queued message is not history yet: it joins the thread when its turn starts.
    expect(detail.messages.map(m => m.content)).toEqual(['first']);
    expect(detail.queued.map(q => q.content)).toEqual(['second']);
  });

  it('writes straight into a live turn instead of queueing, and marks the row injected', async () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    const live = mockLiveTurn();
    expect(chat.sendMessage(session.id, 'first')).toEqual({ queued: false });

    const result = chat.sendMessage(session.id, 'second');
    expect(result).toEqual({ queued: false, injected: true });
    expect(live.send).toHaveBeenCalledWith('second');

    const detail = chat.getSessionDetail(session.id);
    expect(detail.messages.map(m => ({ content: m.content, injected: m.injected }))).toEqual([
      { content: 'first', injected: 0 },
      { content: 'second', injected: 1 },
    ]);
    expect(detail.queued).toEqual([]);

    live.resolve({ ok: true, resultText: 'reply', sessionId: 'sess-1', costUsd: 0 });
    await flush();
  });

  it('rejects a message when the project folder is gone', () => {
    const { projectId, projectDir } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    fs.rmSync(projectDir, { recursive: true, force: true });
    expect(() => chat.sendMessage(session.id, 'hello')).toThrow(/project folder/);
  });

  it('names the chat after the first message and records the assistant reply', async () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    mockTurn({ ok: true, resultText: 'Hello there!', sessionId: 'claude-sess-1', costUsd: 0.05 });

    chat.sendMessage(session.id, 'What is the meaning of life?');
    expect(chat.getSessionDetail(session.id).session.status).toBe('running');

    await flush();

    const detail = chat.getSessionDetail(session.id);
    expect(detail.session.status).toBe('idle');
    expect(detail.session.name).toBe('What is the meaning of life?');
    expect(detail.session.cost_usd).toBeCloseTo(0.05);
    expect(detail.messages.map(m => m.role)).toEqual(['user', 'assistant']);
    expect(detail.messages[1].content).toBe('Hello there!');

    const [call] = runClaude.mock.calls;
    expect(call[0].resume).toBeNull();
  });

  it('clips a long first message into a clean tab label, first line only', async () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    mockTurn({ ok: true, resultText: 'ok', sessionId: 'sess-1', costUsd: 0 });

    chat.sendMessage(session.id, `${'word '.repeat(30)}\nsecond line`);
    await flush();

    const { name } = chat.getSessionDetail(session.id).session;
    expect(name.length).toBeLessThanOrEqual(48);
    expect(name.endsWith('...')).toBe(true);
    expect(name).not.toContain('[truncated]');
    expect(name).not.toContain('\n');
  });

  it('runs in the project folder and tells Claude where every repo lives', async () => {
    const { projectId, projectDir, repoPath } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    mockTurn({ ok: true, resultText: 'hi', sessionId: 'claude-sess-1', costUsd: 0 });

    chat.sendMessage(session.id, 'hello');
    await flush();

    const [call] = runClaude.mock.calls;
    expect(call[0].cwd).toBe(projectDir);
    expect(call[0].prompt).toContain(repoPath);
  });

  it('resumes the claude session id on later turns instead of rebuilding the first prompt', async () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    mockTurn({ ok: true, resultText: 'first reply', sessionId: 'claude-sess-1', costUsd: 0 });
    chat.sendMessage(session.id, 'first message');
    await flush();

    mockTurn({ ok: true, resultText: 'second reply', sessionId: 'claude-sess-1', costUsd: 0 });
    chat.sendMessage(session.id, 'second message');
    await flush();

    const secondCall = runClaude.mock.calls[1][0];
    expect(secondCall.resume).toBe('claude-sess-1');
    expect(secondCall.prompt).toBe('second message');
  });

  it('marks the session as errored and records the failure when the turn fails', async () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    mockTurn({ ok: false, error: 'boom' });

    chat.sendMessage(session.id, 'hello');
    await flush();

    const detail = chat.getSessionDetail(session.id);
    expect(detail.session.status).toBe('error');
    expect(detail.messages[1].content).toBe('Error: boom');
  });
});

describe('queued messages', () => {
  it('dispatches the queue FIFO as its own resumed turns once the session frees up', async () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    mockTurn({ ok: true, resultText: 'reply 1', sessionId: 'sess-1', costUsd: 0 });
    mockTurn({ ok: true, resultText: 'reply 2', sessionId: 'sess-1', costUsd: 0 });
    mockTurn({ ok: true, resultText: 'reply 3', sessionId: 'sess-1', costUsd: 0 });

    chat.sendMessage(session.id, 'first');
    chat.sendMessage(session.id, 'second');
    chat.sendMessage(session.id, 'third');
    await flush();
    await flush();
    await flush();

    const detail = chat.getSessionDetail(session.id);
    expect(detail.session.status).toBe('idle');
    expect(detail.queued).toEqual([]);
    expect(detail.messages.map(m => m.content)).toEqual(['first', 'reply 1', 'second', 'reply 2', 'third', 'reply 3']);
    // Each one ran as its own turn, resumed on the same claude session, in send order.
    expect(runClaude.mock.calls.slice(1).map(c => c[0].prompt)).toEqual(['second', 'third']);
    expect(runClaude.mock.calls.slice(1).every(c => c[0].resume === 'sess-1')).toBe(true);
  });

  it('drops a queued message before its turn starts, and only once', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    runClaude.mockReturnValueOnce({ promise: new Promise<ClaudeResult>(() => {}), cancel: vi.fn() });
    chat.sendMessage(session.id, 'first');
    chat.sendMessage(session.id, 'second');

    const [queued] = chat.getSessionDetail(session.id).queued;
    chat.removeQueued(session.id, queued.id);
    expect(chat.getSessionDetail(session.id).queued).toEqual([]);
    expect(() => chat.removeQueued(session.id, queued.id)).toThrow(/not found/);
  });

  it('still runs what is queued behind a canceled turn', async () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    let resolveTurn!: (r: ClaudeResult) => void;
    runClaude.mockReturnValueOnce({
      promise: new Promise<ClaudeResult>(r => {
        resolveTurn = r;
      }),
      cancel: vi.fn(),
    });
    mockTurn({ ok: true, resultText: 'reply 2', sessionId: 'sess-1', costUsd: 0 });

    chat.sendMessage(session.id, 'first');
    chat.sendMessage(session.id, 'second');
    chat.cancelMessage(session.id);
    resolveTurn({ ok: false, sessionId: 'sess-1', error: 'canceled' });
    await flush();
    await flush();

    const detail = chat.getSessionDetail(session.id);
    expect(detail.queued).toEqual([]);
    expect(detail.messages.map(m => m.content)).toEqual(['first', '(canceled by the user)', 'second', 'reply 2']);
  });

  it('still runs what is queued behind a failed turn', async () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    mockTurn({ ok: false, error: 'boom' });
    mockTurn({ ok: true, resultText: 'reply 2', sessionId: 'sess-1', costUsd: 0 });

    chat.sendMessage(session.id, 'first');
    chat.sendMessage(session.id, 'second');
    await flush();
    await flush();

    const detail = chat.getSessionDetail(session.id);
    expect(detail.session.status).toBe('idle');
    expect(detail.queued).toEqual([]);
    expect(detail.messages.map(m => m.content)).toEqual(['first', 'Error: boom', 'second', 'reply 2']);
  });

  it('picks a queue back up after a restart interrupted the turn it was waiting on', async () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    insert('chat_messages', { session_id: session.id, role: 'user', content: 'first', created_at: nowIso() });
    insert('chat_queue', { session_id: session.id, content: 'second', created_at: nowIso() });
    run('UPDATE chat_sessions SET status = ? WHERE id = ?', 'running', session.id);
    mockTurn({ ok: true, resultText: 'reply 2', sessionId: 'sess-1', costUsd: 0 });

    chat.recoverOrphanChats();
    await flush();

    const detail = chat.getSessionDetail(session.id);
    expect(detail.session.status).toBe('idle');
    expect(detail.queued).toEqual([]);
    expect(detail.messages.map(m => m.content)).toEqual([
      'first',
      '(interrupted by a server restart)',
      'second',
      'reply 2',
    ]);
  });
});

describe('cancelMessage', () => {
  it('rejects canceling a session with no active reply', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    expect(() => chat.cancelMessage(session.id)).toThrow(/no active reply/);
  });

  it('invokes the in-flight cancel handle and records a canceled message', async () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    let resolveTurn!: (r: ClaudeResult) => void;
    const cancel = vi.fn();
    runClaude.mockReturnValueOnce({
      promise: new Promise<ClaudeResult>(r => {
        resolveTurn = r;
      }),
      cancel,
    });

    chat.sendMessage(session.id, 'hello');
    chat.cancelMessage(session.id);
    expect(cancel).toHaveBeenCalledOnce();

    resolveTurn({ ok: false, sessionId: 'claude-sess-1', error: 'canceled' });
    await flush();

    const detail = chat.getSessionDetail(session.id);
    expect(detail.session.status).toBe('idle');
    expect(detail.messages[1].content).toBe('(canceled by the user)');
  });
});

describe('redirectMessage', () => {
  it('rejects when there is no active reply', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    expect(() => chat.redirectMessage(session.id, 'hi')).toThrow(/no active reply/);
  });

  it('rejects a running turn with no live handle instead of guessing', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    runClaude.mockReturnValueOnce({ promise: new Promise<ClaudeResult>(() => {}), cancel: vi.fn() });
    chat.sendMessage(session.id, 'first');
    expect(() => chat.redirectMessage(session.id, 'do this instead')).toThrow(/cannot be interrupted/);
  });

  it('interrupts the live process and queues the replacement to run next, resumed on the same claude session id', async () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    const live = mockLiveTurn();
    chat.sendMessage(session.id, 'first');

    expect(chat.redirectMessage(session.id, 'do this instead')).toEqual({ queued: true });
    expect(live.interrupt).toHaveBeenCalledOnce();

    mockTurn({ ok: true, resultText: 'redirected reply', sessionId: 'sess-1', costUsd: 0 });
    live.resolve({ ok: false, sessionId: 'sess-1', error: 'canceled' });
    await flush();
    await flush();

    const detail = chat.getSessionDetail(session.id);
    expect(detail.session.status).toBe('idle');
    expect(detail.queued).toEqual([]);
    expect(detail.messages.map(m => m.content)).toEqual([
      'first',
      '(canceled by the user)',
      '(the previous reply was stopped to send this message)\n\ndo this instead',
      'redirected reply',
    ]);
    // The replacement resumed on the same claude session id the interrupted turn had.
    const secondCall = runClaude.mock.calls[1][0];
    expect(secondCall.resume).toBe('sess-1');
  });
});

describe('readEvents', () => {
  it('returns nothing for a session that has never run a turn', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    expect(chat.readEvents(session.id)).toEqual([]);
  });

  it('brackets each turn with turn_start and turn_done so a reload can find the live one', async () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    mockTurn({ ok: true, resultText: 'first reply', sessionId: 'claude-sess-1', costUsd: 0 });
    chat.sendMessage(session.id, 'first');
    await flush();

    mockTurn({ ok: true, resultText: 'second reply', sessionId: 'claude-sess-1', costUsd: 0 });
    chat.sendMessage(session.id, 'second');
    await flush();

    const types = chat.readEvents(session.id).map(e => e.type);
    expect(types).toEqual(['turn_start', 'turn_done', 'turn_start', 'turn_done']);
    // The UI slices from the last turn_start to show only the turn in flight.
    expect(types.lastIndexOf('turn_start')).toBe(2);
  });
});

describe('deleteSession', () => {
  it('removes the session, its messages and its transcript', async () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    mockTurn({ ok: true, resultText: 'hi', sessionId: 'sess-1', costUsd: 0 });
    chat.sendMessage(session.id, 'hello');
    await flush();
    expect(chat.readEvents(session.id).length).toBeGreaterThan(0);

    chat.deleteSession(session.id);
    expect(() => chat.getSessionOrThrow(session.id)).toThrow(/not found/);
    expect(one('SELECT id FROM chat_messages WHERE session_id = ?', session.id)).toBeNull();
    expect(chat.readEvents(session.id)).toEqual([]);
  });
});

describe('recoverOrphanChats', () => {
  it('flips sessions left running by a crash to error and leaves a note', () => {
    const { projectId } = seedProject();
    const session = chat.createSession(projectId, 1, {});
    insert('chat_messages', { session_id: session.id, role: 'user', content: 'hi', created_at: nowIso() });
    // Mimic a crash mid-turn: status stuck at 'running' with no in-memory activeChats
    // entry. Set it directly because updateSession refuses to touch a running session.
    run('UPDATE chat_sessions SET status = ? WHERE id = ?', 'running', session.id);

    chat.recoverOrphanChats();

    const detail = chat.getSessionDetail(session.id);
    expect(detail.session.status).toBe('error');
    expect(detail.messages.at(-1)?.content).toBe('(interrupted by a server restart)');
  });
});

// A chat message that says @doc:<slug> hands the agent the document as a file,
// staged beside the chat's transcripts rather than in the project folder it runs in.
describe('document references in chat', () => {
  it('stages the referenced document and names it in the prompt, leaving other turns untouched', async () => {
    const { projectId } = seedProject();
    docs.createNote(projectId, {
      title: 'API spec',
      description: 'What the API returns',
      content: '# API',
      userId: null,
    });
    const session = chat.createSession(projectId, 1, {});

    mockTurn({ ok: true, resultText: 'hi', sessionId: 'claude-chat-docs', costUsd: 0 });
    chat.sendMessage(session.id, 'Explain @doc:api-spec to me');
    await flush();
    const prompt = runClaude.mock.calls[0][0].prompt as string;
    const staged = path.join(CHATS_DIR, `chat-${session.id}-files`, 'docs', 'api-spec.md');
    expect(prompt).toContain('## Referenced documents');
    expect(prompt).toContain(`- @doc:api-spec: ${staged} - API spec - What the API returns (text/markdown)`);
    expect(fs.readFileSync(staged, 'utf8')).toBe('# API');

    mockTurn({ ok: true, resultText: 'sure', sessionId: 'claude-chat-docs', costUsd: 0 });
    chat.sendMessage(session.id, 'second message');
    await flush();
    expect(runClaude.mock.calls[1][0].prompt).toBe('second message');
  });

  it('a message joining a live turn carries its documents too', async () => {
    const { projectId } = seedProject();
    docs.createNote(projectId, { title: 'Brand kit', content: 'colours', userId: null });
    const session = chat.createSession(projectId, 1, {});
    const live = mockLiveTurn();
    chat.sendMessage(session.id, 'first');
    await flush();

    const res = chat.sendMessage(session.id, 'Use @doc:brand-kit');
    expect(res.injected).toBe(true);
    const sent = String((live.send as any).mock.calls[0][0]);
    expect(sent).toContain('Use @doc:brand-kit');
    expect(sent).toContain('## Referenced documents');
    expect(sent).toContain(path.join(CHATS_DIR, `chat-${session.id}-files`, 'docs', 'brand-kit.md'));
    live.resolve({ ok: true, resultText: 'done', sessionId: 'claude-chat-live', costUsd: 0 });
    await flush();
  });
});
