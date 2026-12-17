import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import type {
  ChatEventMessage,
  DraftEventMessage,
  JobEventMessage,
  PlanEventMessage,
  RunEventMessage,
  SseMessage,
  StateScope,
  User,
} from '@friday/shared';
import { projectRole } from './auth.js';
import { one } from './db.js';

// What each emitter puts on the bus: the envelope its message type describes,
// minus the `type` tag this file adds on the way out.
type Body<T extends SseMessage> = Omit<T, 'type'>;

// 'state'       - persisted data changed; clients refetch what the scope covers.
// 'run_event'   - { run_id, task_id, project_id, event } live agent activity.
// 'chat_event'  - { session_id, project_id, event } live chat turn activity.
// 'plan_event'  - { session_id, project_id, event } live plan-mode turn activity.
// 'draft_event' - { draft_id, project_id, event } live "Generate with AI" activity.
//                 The draft is a persisted row every tab can see, so the scope is its
//                 id; the board matches events to the drafting row they belong to.
// 'job_event'   - { job_id, user_id, event } live operator job activity. A job belongs to
//                 one person, so it reaches that user's connections only, whatever the project.
//
// Delivery is by project membership: every activity envelope carries a project_id,
// and a connection only receives one when its user can see that project - an instance
// owner or admin sees everything, anyone else needs a project_members row (this is
// exactly auth.projectRole). A `state` event with a project_id in its scope follows
// the same rule; an unscoped one has no project to check, so it goes to everyone, as
// it always did.
export const bus = new EventEmitter();
bus.setMaxListeners(300);

// How long one connection trusts its own answer to "may this user see project N".
// A busy run then costs one membership query per project rather than one per event,
// and a membership change still reaches an already-open tab within this window.
const MEMBERSHIP_TTL_MS = 15_000;

// A burst of writes is collected for this long and leaves as one message per scope.
const STATE_COALESCE_MS = 150;

// Every open stream, so a graceful shutdown can end them instead of leaving the
// HTTP server waiting on connections that would otherwise sit open forever.
const clients = new Set<{ res: Response; heartbeat: NodeJS.Timeout }>();

// A scope with nothing in it is the same thing as no scope at all.
const normalizeScope = (scope?: StateScope): StateScope | undefined =>
  scope && (scope.project_id != null || scope.task_id != null) ? scope : undefined;

const scopeKey = (scope?: StateScope): string => `${scope?.project_id ?? ''}:${scope?.task_id ?? ''}`;

export function sseHandler(req: Request, res: Response): void {
  // requireAuth runs before this route, so req.user is set on every real connection.
  const user: User | undefined = req.user;

  // Per-connection, short-lived membership answers - see MEMBERSHIP_TTL_MS.
  const membership = new Map<number, { at: number; visible: boolean }>();
  const canSee = (projectId?: number): boolean => {
    if (projectId == null) return true; // not about any one project
    if (!user) return false;
    if (user.role === 'owner' || user.role === 'admin') return true; // instance-wide access
    const now = Date.now();
    const hit = membership.get(projectId);
    if (hit && now - hit.at < MEMBERSHIP_TTL_MS) return hit.visible;
    let visible = false;
    try {
      visible = projectRole(user, projectId) !== null;
    } catch {
      visible = false; // a project that vanished mid-run is not visible to anyone
    }
    membership.set(projectId, { at: now, visible });
    return visible;
  };

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write('retry: 2000\n\n');
  const send = (payload: SseMessage) => res.write(`data: ${JSON.stringify(payload)}\n\n`);

  // Coalescing is per scope: a burst on one project collapses into one message for
  // that project and leaves another project's scope alone. An unscoped event in the
  // same window subsumes every scope beside it, since "refetch everything" already
  // covers whatever those scopes asked for.
  let stateTimer: NodeJS.Timeout | null = null;
  let pending = new Map<string, StateScope | undefined>();
  const flushState = () => {
    stateTimer = null;
    const scopes = [...pending.values()];
    pending = new Map();
    if (scopes.some(s => s === undefined)) {
      send({ type: 'state' });
      return;
    }
    for (const scope of scopes) if (canSee(scope!.project_id)) send({ type: 'state', scope });
  };
  const onState = (scope?: StateScope) => {
    const normalized = normalizeScope(scope);
    pending.set(scopeKey(normalized), normalized);
    if (!stateTimer) stateTimer = setTimeout(flushState, STATE_COALESCE_MS);
  };

  const onRunEvent = (payload: Body<RunEventMessage>) => {
    if (canSee(payload.project_id)) send({ type: 'run_event', ...payload });
  };
  const onChatEvent = (payload: Body<ChatEventMessage>) => {
    if (canSee(payload.project_id)) send({ type: 'chat_event', ...payload });
  };
  const onPlanEvent = (payload: Body<PlanEventMessage>) => {
    if (canSee(payload.project_id)) send({ type: 'plan_event', ...payload });
  };
  const onDraftEvent = (payload: Body<DraftEventMessage>) => {
    if (canSee(payload.project_id)) send({ type: 'draft_event', ...payload });
  };
  const onJobEvent = (payload: Body<JobEventMessage>) => {
    if (user && payload.user_id === user.id) send({ type: 'job_event', ...payload });
  };

  bus.on('state', onState);
  bus.on('run_event', onRunEvent);
  bus.on('chat_event', onChatEvent);
  bus.on('plan_event', onPlanEvent);
  bus.on('draft_event', onDraftEvent);
  bus.on('job_event', onJobEvent);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25000);
  const client = { res, heartbeat };
  clients.add(client);
  req.on('close', () => {
    clients.delete(client);
    clearInterval(heartbeat);
    if (stateTimer) clearTimeout(stateTimer);
    bus.off('state', onState);
    bus.off('run_event', onRunEvent);
    bus.off('chat_event', onChatEvent);
    bus.off('plan_event', onPlanEvent);
    bus.off('draft_event', onDraftEvent);
    bus.off('job_event', onJobEvent);
  });
}

// Graceful shutdown: end every open stream and stop its heartbeat so the HTTP
// server's close() can finish instead of waiting on connections that never end
// on their own. The 'close' listener above still fires for each one and does
// the rest of its own cleanup (bus listeners, the client set entry).
export function closeAll(): void {
  for (const client of clients) {
    clearInterval(client.heartbeat);
    client.res.end();
  }
}

// Persisted data changed. Pass the project (and the task, when the change is about
// one) so the message reaches only that project's members and every other tab
// refetches nothing. Omit the scope only when the change genuinely is not about one
// project - it then wakes every client, which is what every call did before scopes.
export const emitState = (scope?: StateScope): void => {
  bus.emit('state', normalizeScope(scope));
};

// The scope for a change to one task, for the callers that hold only its id: the
// project comes off the row, one indexed lookup next to the write they just did.
export const taskScope = (taskId: number): StateScope => {
  const t = one<{ project_id: number }>('SELECT project_id FROM tasks WHERE id = ?', taskId);
  return t ? { project_id: t.project_id, task_id: taskId } : { task_id: taskId };
};

// The same for a run: an unknown run yields an empty scope, which emitState treats
// as no scope at all, so a missing row can only ever over-deliver, never under.
export const runScope = (runId: number): StateScope => {
  const r = one<{ project_id: number; task_id: number }>('SELECT project_id, task_id FROM runs WHERE id = ?', runId);
  return r ? { project_id: r.project_id, task_id: r.task_id } : {};
};
