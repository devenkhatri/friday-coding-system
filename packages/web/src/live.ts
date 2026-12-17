import { useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { SseMessage, StateScope } from './api';

// The live event stream, from the one EventSource in App.tsx to the components that
// read it. It used to be `window` CustomEvents named `friday:<type>`, which every
// consumer had to re-describe with its own inline envelope type and a cast; this is
// the same fan-out over the SseMessage union, so the payload types come from
// @friday/shared and a typo in an event name is a compile error.

type Message<T extends SseMessage['type']> = Extract<SseMessage, { type: T }>;
type Handler<T extends SseMessage['type']> = (message: Message<T>) => void;

const listeners = new Map<string, Set<(message: SseMessage) => void>>();

// Subscribe outside a component (inside one, prefer useLiveEvent). Returns the
// unsubscribe, so it drops straight into a useEffect cleanup.
export function onLive<T extends SseMessage['type']>(type: T, handler: Handler<T>): () => void {
  const fn = handler as (message: SseMessage) => void;
  let set = listeners.get(type);
  if (!set) {
    set = new Set();
    listeners.set(type, set);
  }
  set.add(fn);
  return () => {
    set.delete(fn);
  };
}

// Called by LiveUpdates for every message the server sends. Iterating a copy keeps
// a handler that unsubscribes (or subscribes) mid-dispatch from disturbing the rest.
export function emitLive(message: SseMessage): void {
  const set = listeners.get(message.type);
  if (!set?.size) return;
  for (const fn of [...set]) fn(message);
}

// Subscribes for the component's lifetime and always calls the newest handler and
// filter, so neither has to be wrapped in useCallback and a re-render never drops
// an event by tearing the subscription down and building it back up.
export function useLiveEvent<T extends SseMessage['type']>(
  type: T,
  handler: Handler<T>,
  filter?: (message: Message<T>) => boolean,
): void {
  const latest = useRef({ handler, filter });
  latest.current = { handler, filter };
  useEffect(
    () =>
      onLive(type, message => {
        const { handler: h, filter: f } = latest.current;
        if (f && !f(message)) return;
        h(message);
      }),
    [type],
  );
}

// ---------- what a `state` event invalidates ----------

// Query keys in this app are `[name, ...ids]`, and the only id that can be read off
// a key without knowing the route is the one in these: for each of these names,
// queryKey[1] is a project id (a number or the string from useParams - hence the
// String() compare below). Everything else is either instance-wide with no id at all
// (`['dashboard']`, `['users']`, `['models']`, `['bootstrap']`, ...) or keyed by
// something whose project the client cannot resolve - a task, run, chat/plan session,
// draft or doc id. Both of those groups are invalidated by every scoped state event,
// which is what keeps a scoped refetch from ever leaving a stale screen behind: task
// detail (`['task', id]`), the run views and the cross-project lists all still update.
const PROJECT_KEYED = new Set([
  'board',
  'chat-sessions',
  'context',
  'docs',
  'github',
  'github-repos',
  'lessons',
  'mcp',
  'memory',
  'plan-sessions',
  'project',
  'repo-branches',
  'repo-heads',
  'workflows',
]);

// A `state` event with no scope means the server could not attribute the change, so
// every query refetches, exactly as it did before scopes existed. A scoped one spares
// the queries that belong to a different project - which is the whole point on an
// instance where two projects are busy at once.
export function invalidateForState(qc: QueryClient, scope?: StateScope): void {
  if (scope?.project_id == null) {
    void qc.invalidateQueries();
    return;
  }
  const projectId = String(scope.project_id);
  void qc.invalidateQueries({
    predicate: query => {
      const [name, id] = query.queryKey as unknown[];
      if (typeof name !== 'string' || !PROJECT_KEYED.has(name)) return true;
      return String(id) === projectId;
    },
  });
}
