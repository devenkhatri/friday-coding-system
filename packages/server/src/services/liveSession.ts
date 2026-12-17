// In-memory registry of live Claude sessions a human can steer: task run stages,
// chat sessions, and plan-mode whiteboards. One lookup for "is there a live
// handle for this thing, and can I write to it" instead of three copies of the
// same map.
//
// Memory only, on purpose. A stage or plan turn reattached after a Friday
// restart has a pid and an output file but no stdin pipe, so it genuinely
// cannot be steered. An empty registry after a restart is the honest
// representation of that - it is the state the UI should read as "Friday
// restarted while this was working". Do not add persistence here.
//
// Typed against a local structural handle rather than importing claude.ts's
// ClaudeHandle, so this module has no consumers and no coupling until the
// interactive send/interrupt handle from ticket #60 lands.

export type Surface = 'run' | 'chat' | 'plan';

export interface LiveHandle {
  pid?: number | null;
  send: (text: string) => boolean;
  interrupt: () => boolean;
  // Optional: only claude.ts's real ClaudeHandle implements this. Pushes a
  // steerable session's deadline out by `addMs`, never past `startedAt + capMs`.
  extendTimeout?: (addMs: number, capMs: number) => void;
}

interface Registration {
  handle: LiveHandle;
  steerable: boolean;
}

const registry = new Map<string, Map<string, Registration>>();

function key(surface: Surface, id: number): string {
  return `${surface}:${id}`;
}

export function register(
  surface: Surface,
  id: number,
  role: string,
  handle: LiveHandle,
  opts?: { steerable?: boolean },
): void {
  const k = key(surface, id);
  let roles = registry.get(k);
  if (!roles) {
    roles = new Map();
    registry.set(k, roles);
  }
  roles.set(role, { handle, steerable: opts?.steerable ?? true });
}

// Without a role, clears every role under this id. Safe to call twice.
export function release(surface: Surface, id: number, role?: string): void {
  const k = key(surface, id);
  const roles = registry.get(k);
  if (!roles) return;
  if (role === undefined) {
    registry.delete(k);
    return;
  }
  roles.delete(role);
  if (roles.size === 0) registry.delete(k);
}

// Without a role, true if any role under this id is live.
export function isLive(surface: Surface, id: number, role?: string): boolean {
  const roles = registry.get(key(surface, id));
  if (!roles) return false;
  if (role !== undefined) return roles.get(role)?.steerable ?? false;
  for (const reg of roles.values()) if (reg.steerable) return true;
  return false;
}

export function send(surface: Surface, id: number, role: string, text: string): boolean {
  const reg = registry.get(key(surface, id))?.get(role);
  if (!reg || !reg.steerable) return false;
  try {
    return reg.handle.send(text);
  } catch {
    return false;
  }
}

export function interrupt(surface: Surface, id: number, role: string): boolean {
  const reg = registry.get(key(surface, id))?.get(role);
  if (!reg || !reg.steerable) return false;
  try {
    return reg.handle.interrupt();
  } catch {
    return false;
  }
}

export function liveRoles(surface: Surface, id: number): string[] {
  const roles = registry.get(key(surface, id));
  if (!roles) return [];
  return [...roles.entries()].filter(([, reg]) => reg.steerable).map(([role]) => role);
}

// A message a human sends while a stage is steerable buys the stage more time
// to act on it, capped so an unattended runaway still dies eventually. A no-op
// for a handle that does not implement it (only claude.ts's real ClaudeHandle
// does) or that has gone stale between the lookup and the call.
export function extendTimeout(surface: Surface, id: number, role: string, addMs: number, capMs: number): void {
  const reg = registry.get(key(surface, id))?.get(role);
  if (!reg || !reg.steerable || !reg.handle.extendTimeout) return;
  try {
    reg.handle.extendTimeout(addMs, capMs);
  } catch {
    // best effort; a stale or already-exited handle just misses this extension
  }
}
