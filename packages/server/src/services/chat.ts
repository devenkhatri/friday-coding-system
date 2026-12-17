import fs from 'node:fs';
import path from 'node:path';
import { one, many, insert, update, run } from '../db.js';
import type { ChatSessionRow, ChatQueueRow, ProjectRow, RepoRow } from '../db/rows.js';
import * as memorySelect from './memorySelect.js';
import { runClaude } from './claude.js';
import * as liveSession from './liveSession.js';
import {
  PERMISSION_MODES,
  DEFAULT_TOOLS,
  READONLY_TOOLS,
  EFFORT_VALUES,
  DEFAULT_EFFORT,
  type PermissionMode,
} from '../workflow-schema.js';
import { isKnownModel } from './models.js';
import { bus, emitState } from '../sse.js';
import { CHATS_DIR, projectDir } from '../env.js';
import * as docs from './docs.js';
import { nowIso, truncate, redactSecrets, errorMessage, HttpError } from '../util.js';
import { log } from '../log.js';
import type { ChatSession, ChatMessage, QueuedChatMessage, ChatSessionDetail } from '@friday/shared';

// Interactive chat sessions: a live, human-in-the-loop conversation with the Claude
// CLI, unlike Runs which are autonomous multi-stage workflows in an isolated
// worktree. A session runs in the project folder itself, so one chat reaches every
// repo in the project. Each session reuses the CLI's own --resume continuity, so
// Friday only needs to remember the claude session id per chat.

type SessionRow = ChatSessionRow;

type QueuedRow = ChatQueueRow;

const PUBLIC_COLS = 'id, project_id, name, model, permission_mode, effort, status, cost_usd, created_at, updated_at';

const knownEffort = (value: unknown): boolean => EFFORT_VALUES.includes(String(value));
const isPermissionMode = (value: unknown): value is PermissionMode =>
  typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value);
const activeChats = new Map<number, { cancel: (() => void) | null; canceled: boolean }>();

// What a route hands createSession/updateSession after its own zod schema has
// settled that each field, if sent, is a string; whether it is a *known* model,
// permission mode or effort level is this module's own call (see below).
export interface SessionSettingsInput {
  name?: string;
  model?: string;
  permission_mode?: string;
  effort?: string;
}

const getSession = (id: number): SessionRow | null => one<SessionRow>('SELECT * FROM chat_sessions WHERE id = ?', id);

export function listSessions(projectId: number): ChatSession[] {
  return many<ChatSession>(
    `SELECT ${PUBLIC_COLS} FROM chat_sessions WHERE project_id = ? ORDER BY updated_at DESC`,
    projectId,
  );
}

export function getSessionOrThrow(id: number): SessionRow {
  const s = getSession(id);
  if (!s) throw new HttpError(404, 'chat session not found');
  return s;
}

function publicSession(s: SessionRow): ChatSession {
  return {
    id: s.id,
    project_id: s.project_id,
    name: s.name,
    model: s.model,
    permission_mode: s.permission_mode,
    effort: s.effort,
    status: s.status as ChatSession['status'],
    cost_usd: s.cost_usd,
    created_at: s.created_at,
    updated_at: s.updated_at,
  };
}

export function createSession(projectId: number, userId: number, body: SessionSettingsInput): ChatSession {
  if (!one('SELECT id FROM projects WHERE id = ?', projectId)) throw new HttpError(404, 'project not found');
  const model = body.model !== undefined && isKnownModel(body.model) ? body.model : 'sonnet';
  const permissionMode: PermissionMode = isPermissionMode(body.permission_mode) ? body.permission_mode : 'default';
  const effort = knownEffort(body.effort) ? String(body.effort) : DEFAULT_EFFORT;
  const name =
    String(body.name ?? '')
      .trim()
      .slice(0, 60) || 'New chat';
  const now = nowIso();
  const id = insert('chat_sessions', {
    project_id: projectId,
    name,
    model,
    permission_mode: permissionMode,
    effort,
    claude_session_id: null,
    status: 'idle',
    cost_usd: 0,
    created_by: userId,
    created_at: now,
    updated_at: now,
  });
  emitState({ project_id: projectId });
  return publicSession(getSession(id)!);
}

export function getSessionDetail(id: number): ChatSessionDetail {
  const s = getSessionOrThrow(id);
  return { session: publicSession(s), messages: getMessages(id), queued: getQueued(id) };
}

export function getMessages(sessionId: number): ChatMessage[] {
  return many<ChatMessage>(
    'SELECT id, role, content, injected, created_at FROM chat_messages WHERE session_id = ? ORDER BY id',
    sessionId,
  );
}

export function getQueued(sessionId: number): QueuedChatMessage[] {
  return many<QueuedChatMessage>(
    'SELECT id, content, created_at FROM chat_queue WHERE session_id = ? ORDER BY id',
    sessionId,
  );
}

// Dropping a queued message is only possible before its turn starts; once it is
// dispatched it has left the queue and is a real message like any other.
export function removeQueued(sessionId: number, queueId: number): void {
  const session = getSessionOrThrow(sessionId);
  const res = run('DELETE FROM chat_queue WHERE id = ? AND session_id = ?', queueId, sessionId);
  if (!Number(res.changes)) throw new HttpError(404, 'queued message not found');
  emitState({ project_id: session.project_id });
}

export function updateSession(id: number, body: SessionSettingsInput): void {
  const s = getSessionOrThrow(id);
  if (s.status === 'running') throw new HttpError(400, 'cannot change settings while a reply is in progress');
  const patch: Record<string, unknown> = {};
  if (body.name !== undefined) {
    const n = body.name.trim().slice(0, 60);
    if (!n) throw new HttpError(400, 'name is required');
    patch.name = n;
  }
  if (body.model !== undefined) {
    if (!isKnownModel(body.model)) throw new HttpError(400, 'unknown model');
    patch.model = body.model;
  }
  if (body.permission_mode !== undefined) {
    if (!isPermissionMode(body.permission_mode)) throw new HttpError(400, 'unknown permission mode');
    patch.permission_mode = body.permission_mode;
  }
  if (body.effort !== undefined) {
    if (!knownEffort(body.effort)) throw new HttpError(400, 'unknown effort level');
    patch.effort = body.effort;
  }
  if (!Object.keys(patch).length) return;
  patch.updated_at = nowIso();
  update('chat_sessions', id, patch);
  emitState({ project_id: s.project_id });
}

export function deleteSession(id: number): void {
  const s = getSessionOrThrow(id);
  if (s.status === 'running') {
    const entry = activeChats.get(id);
    if (entry) {
      entry.canceled = true;
      entry.cancel?.();
    }
    activeChats.delete(id);
  }
  run('DELETE FROM chat_sessions WHERE id = ?', id);
  try {
    fs.rmSync(path.join(CHATS_DIR, `chat-${id}.jsonl`), { force: true });
  } catch {
    /* best effort */
  }
  emitState({ project_id: s.project_id });
}

// ---------- transcript events (tool activity while a turn is running) ----------

function emitChatEvent(session: { id: number; project_id: number }, event: Record<string, unknown>): void {
  // Same redaction rule as run transcripts: secrets never reach disk or a browser.
  const json = redactSecrets(JSON.stringify({ ts: nowIso(), ...event }));
  try {
    fs.appendFileSync(path.join(CHATS_DIR, `chat-${session.id}.jsonl`), json + '\n');
  } catch {
    /* transcript loss must not kill the turn */
  }
  bus.emit('chat_event', {
    session_id: session.id,
    project_id: session.project_id,
    event: JSON.parse(json) as Record<string, unknown>,
  });
}

export function readEvents(sessionId: number): Record<string, unknown>[] {
  const f = path.join(CHATS_DIR, `chat-${sessionId}.jsonl`);
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(l => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((e): e is Record<string, unknown> => e !== null);
}

// ---------- turns ----------

function buildFirstPrompt(
  project: ProjectRow,
  cwd: string,
  repos: Pick<RepoRow, 'name' | 'path'>[],
  permissionMode: string,
  text: string,
): string {
  const repoList = repos.length
    ? repos.map(r => `- ${r.name}: ${r.path}`).join('\n')
    : '- (no repos registered in this project yet)';
  return [
    `You are Friday's interactive assistant, chatting live with a teammate on project "${project.name}".`,
    `You are running in the project folder ${cwd}, not in a single repo. These are the project's repos; cd into whichever one a request is about, and feel free to work across several in one session:\n${repoList}`,
    `This is a live back-and-forth conversation, not an autonomous run: reply directly and naturally, and if you need a decision just ask inline and wait for the next message. No special protocol or end-of-reply marker is needed.`,
    `Your permission mode is "${permissionMode}"; work within the tools you have been given.`,
    memorySelect.promptBlock(project, { text }),
    `## Message\n${text}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

// An untitled chat takes its tab label from the first message. truncate() is meant
// for transcripts and would stamp "...[truncated]" into the label, so clip plainly
// and keep the first line only, since a tab cannot show a second one anyway.
function titleFrom(text: string): string {
  const line = text.split('\n')[0].trim();
  return line.length > 48 ? line.slice(0, 45).trimEnd() + '...' : line;
}

// A chat's working directory is the project folder, the parent of every repo Friday
// cloned for it, so a single session can move between repos with plain `cd`.
function sessionCwd(session: SessionRow): { project: ProjectRow; cwd: string } {
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', session.project_id);
  if (!project) throw new HttpError(400, 'the project for this session no longer exists');
  const cwd = projectDir(project);
  if (!fs.existsSync(cwd)) throw new HttpError(400, `the project folder ${cwd} is missing`);
  return { project, cwd };
}

// Sending never blocks on the agent. When a live handle for the running turn
// exists, the message is written straight into it and joins history immediately -
// the reply that follows answers it in the same turn, a few seconds later, at the
// agent's next tool boundary. Otherwise (no live handle, e.g. after a restart
// reattach) it falls back to chat_queue and starts its own turn once the session
// frees up, only becoming a chat_messages row when that turn begins, so history
// stays ordered by id either way.
export function sendMessage(sessionId: number, text: string): { queued: boolean; injected?: boolean } {
  text = String(text ?? '').trim();
  if (!text) throw new HttpError(400, 'message is empty');
  const session = getSessionOrThrow(sessionId);
  // Validated up front even when queueing, so a broken session says so while the
  // teammate is still looking at the compose box.
  const { project, cwd } = sessionCwd(session);

  if (session.status === 'running') {
    // A message joining a live turn names documents the same way a turn does.
    const docsSection = docs.promptSection(
      docs.stage(docs.resolve(session.project_id, [text]), path.join(CHATS_DIR, `chat-${sessionId}-files`, 'docs')),
    );
    if (liveSession.send('chat', sessionId, 'main', [text, docsSection].filter(Boolean).join('\n\n'))) {
      insert('chat_messages', {
        session_id: sessionId,
        role: 'user',
        content: text,
        injected: 1,
        created_at: nowIso(),
      });
      emitChatEvent(session, { type: 'human', text });
      emitState({ project_id: session.project_id });
      return { queued: false, injected: true };
    }
    insert('chat_queue', { session_id: sessionId, content: text, created_at: nowIso() });
    emitState({ project_id: session.project_id });
    return { queued: true };
  }
  beginTurn(session, project, cwd, text);
  return { queued: false };
}

// "Stop and redirect": interrupts the live process the same clean way the CLI's
// own interactive session does, instead of a hard kill that could catch it mid
// tool-write, then queues the replacement so it runs next - the same path any
// message typed after the turn ends would take, resumed on the same claude
// session id since the CLI process, not the chat session, is what changes.
export function redirectMessage(sessionId: number, text: string): { queued: boolean } {
  text = String(text ?? '').trim();
  if (!text) throw new HttpError(400, 'message is empty');
  const session = getSessionOrThrow(sessionId);
  if (session.status !== 'running') throw new HttpError(400, 'no active reply to redirect');
  const entry = activeChats.get(sessionId);
  if (!entry) throw new HttpError(400, 'no active reply to redirect');
  if (!liveSession.interrupt('chat', sessionId, 'main')) throw new HttpError(400, 'this reply cannot be interrupted');
  entry.canceled = true;
  insert('chat_queue', {
    session_id: sessionId,
    content: `(the previous reply was stopped to send this message)\n\n${text}`,
    created_at: nowIso(),
  });
  emitState({ project_id: session.project_id });
  return { queued: true };
}

function beginTurn(session: SessionRow, project: ProjectRow, cwd: string, text: string): void {
  const sessionId = session.id;
  const isFirstMessage = getMessages(sessionId).length === 0;
  insert('chat_messages', { session_id: sessionId, role: 'user', content: text, created_at: nowIso() });
  const patch: Record<string, unknown> = { status: 'running', updated_at: nowIso() };
  if (isFirstMessage && session.name === 'New chat') patch.name = titleFrom(text);
  update('chat_sessions', sessionId, patch);
  activeChats.set(sessionId, { cancel: null, canceled: false });
  emitState({ project_id: session.project_id });

  runTurn(sessionId, project, cwd, text).catch((err: unknown) => failTurn(sessionId, errorMessage(err)));
}

// Called at every exit of a turn - done, failed, canceled - and on boot, so a queue
// is never left stranded. One message per turn, oldest first.
function dispatchQueued(sessionId: number): void {
  const next = one<QueuedRow>('SELECT * FROM chat_queue WHERE session_id = ? ORDER BY id LIMIT 1', sessionId);
  if (!next) return;
  const session = getSession(sessionId);
  if (!session || session.status === 'running') return;
  let target: { project: ProjectRow; cwd: string };
  try {
    target = sessionCwd(session);
  } catch (err) {
    // The queue can outlive the folder it was meant to run in; say so once rather
    // than retrying forever or dropping the messages silently.
    run('DELETE FROM chat_queue WHERE session_id = ?', sessionId);
    failTurn(sessionId, `${errorMessage(err)}; the queued messages were dropped`);
    return;
  }
  run('DELETE FROM chat_queue WHERE id = ?', next.id);
  beginTurn(session, target.project, target.cwd, next.content);
}

async function runTurn(sessionId: number, project: ProjectRow, cwd: string, text: string): Promise<void> {
  const session = getSessionOrThrow(sessionId);
  const resume = session.claude_session_id;
  const repos = many<Pick<RepoRow, 'name' | 'path'>>(
    'SELECT name, path FROM repos WHERE project_id = ? ORDER BY name',
    session.project_id,
  );
  // Documents this message names with @doc:<slug>, staged beside the chat's
  // transcripts rather than in the project folder, which is the agent's cwd.
  const docsSection = docs.promptSection(
    docs.stage(docs.resolve(session.project_id, [text]), path.join(CHATS_DIR, `chat-${sessionId}-files`, 'docs')),
  );
  const prompt = [resume ? text : buildFirstPrompt(project, cwd, repos, session.permission_mode, text), docsSection]
    .filter(Boolean)
    .join('\n\n');
  const allowedTools = session.permission_mode === 'default' ? READONLY_TOOLS : DEFAULT_TOOLS;

  emitChatEvent(session, { type: 'turn_start', resumed: !!resume });

  const handle = runClaude({
    cwd,
    outFile: path.join(CHATS_DIR, `chat-${sessionId}-turn-${Date.now()}.jsonl`),
    prompt,
    resume,
    model: session.model,
    effort: session.effort || DEFAULT_EFFORT,
    permissionMode: session.permission_mode,
    allowedTools,
    maxTurns: 100,
    timeoutMs: 30 * 60 * 1000,
    interactive: true,
    onEvent: e => emitChatEvent(session, e),
  });
  const entry = activeChats.get(sessionId);
  if (entry) entry.cancel = handle.cancel;
  if (handle.send && handle.interrupt) {
    liveSession.register('chat', sessionId, 'main', {
      pid: handle.pid,
      send: handle.send,
      interrupt: handle.interrupt,
    });
  }
  const res = await handle.promise;
  liveSession.release('chat', sessionId, 'main');

  if (activeChats.get(sessionId)?.canceled) {
    activeChats.delete(sessionId);
    if (res.sessionId) update('chat_sessions', sessionId, { claude_session_id: res.sessionId });
    update('chat_sessions', sessionId, { status: 'idle', updated_at: nowIso() });
    insert('chat_messages', {
      session_id: sessionId,
      role: 'assistant',
      content: '(canceled by the user)',
      created_at: nowIso(),
    });
    emitChatEvent(session, { type: 'turn_canceled' });
    emitState({ project_id: session.project_id });
    // Cancel stops the reply in flight, not the conversation: anything already
    // queued behind it still gets its turn. Dropping one is its own control.
    dispatchQueued(sessionId);
    return;
  }
  activeChats.delete(sessionId);

  const content = res.ok ? res.resultText?.trim() || '(no reply text)' : `Error: ${res.error ?? 'unknown failure'}`;
  insert('chat_messages', { session_id: sessionId, role: 'assistant', content, created_at: nowIso() });
  update('chat_sessions', sessionId, {
    status: res.ok ? 'idle' : 'error',
    claude_session_id: res.sessionId ?? session.claude_session_id,
    cost_usd: (session.cost_usd ?? 0) + (res.costUsd ?? 0),
    updated_at: nowIso(),
  });
  emitChatEvent(session, { type: 'turn_done', ok: res.ok, error: res.ok ? null : content });
  emitState({ project_id: session.project_id });
  dispatchQueued(sessionId);
}

function failTurn(sessionId: number, message: string): void {
  const session = getSession(sessionId);
  if (!session) return;
  activeChats.delete(sessionId);
  liveSession.release('chat', sessionId, 'main');
  insert('chat_messages', {
    session_id: sessionId,
    role: 'assistant',
    content: `Error: ${truncate(message, 500)}`,
    created_at: nowIso(),
  });
  update('chat_sessions', sessionId, { status: 'error', updated_at: nowIso() });
  emitChatEvent(session, { type: 'turn_done', ok: false, error: truncate(message, 500) });
  emitState({ project_id: session.project_id });
  dispatchQueued(sessionId);
}

export function cancelMessage(sessionId: number): void {
  const session = getSessionOrThrow(sessionId);
  if (session.status !== 'running') throw new HttpError(400, 'no active reply to cancel');
  const entry = activeChats.get(sessionId);
  if (!entry) throw new HttpError(400, 'no active reply to cancel');
  entry.canceled = true;
  entry.cancel?.();
}

// On boot: a session left 'running' by a crash cannot be reattached (the child is gone).
export function recoverOrphanChats(): void {
  const orphans = many<SessionRow>(`SELECT * FROM chat_sessions WHERE status = 'running'`);
  for (const s of orphans) {
    update('chat_sessions', s.id, { status: 'error', updated_at: nowIso() });
    insert('chat_messages', {
      session_id: s.id,
      role: 'assistant',
      content: '(interrupted by a server restart)',
      created_at: nowIso(),
    });
  }
  if (orphans.length) log.info(`Recovered ${orphans.length} interrupted chat session(s) from a previous session.`);

  // Whatever was queued behind those turns outlived the crash in the database, so
  // pick it back up here - the same contract runs get, and the only way a queued
  // message is not silently lost across a restart.
  const waiting = many<{ session_id: number }>('SELECT DISTINCT session_id FROM chat_queue');
  for (const w of waiting) dispatchQueued(w.session_id);
  if (waiting.length) log.info(`Resumed ${waiting.length} chat session(s) with queued messages.`);
}
