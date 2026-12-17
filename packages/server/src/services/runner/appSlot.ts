// A per-project semaphore of one, for stages that boot the product under test
// (docs/workflow-speed-plan.md, Phase 5): two runs of the same project must
// never have an `app: true` stage running a live instance of the product at
// the same time on this machine - each would start its own instance and its
// own Playwright session, which is exactly what made runs 139 and 140 slower
// and flakier than either alone would have been.
//
// In-memory only, keyed by project id. There is nothing to persist: a server
// restart also kills every RunningApp a slot could refer to (see
// appUnderTest.ts), so a fresh process starting with no slots held is
// correct, not a gap.

export interface AppSlotHolder {
  runId: number;
  // The task's own 1-indexed run sequence (state.ts's runNumber), shown to a
  // human instead of the runs.id AUTOINCREMENT value - falls back to the run
  // id only when a caller has no run row handy to compute it from.
  runNumber: number;
  stageTitle: string;
}

export class AppSlotAbortedError extends Error {
  constructor() {
    super('stopped waiting for the product slot');
    this.name = 'AppSlotAbortedError';
  }
}

interface Waiter {
  grant: () => void;
  onAbort: () => void;
}

interface ProjectSlot {
  holder: AppSlotHolder | null;
  queue: Waiter[];
}

const slots = new Map<number, ProjectSlot>();

function slotFor(projectId: number): ProjectSlot {
  let s = slots.get(projectId);
  if (!s) {
    s = { holder: null, queue: [] };
    slots.set(projectId, s);
  }
  return s;
}

// Drop the map entry once nobody holds the slot and nobody is waiting on it,
// so a project that only ever runs one thing at a time does not accumulate an
// empty entry forever.
function tidy(projectId: number, s: ProjectSlot): void {
  if (!s.holder && s.queue.length === 0) slots.delete(projectId);
}

// Who currently holds the slot, if anyone - read this before calling
// acquireAppSlot to decide whether to emit a "waiting" note. acquireAppSlot
// itself reports only when the slot is granted, not who it queued behind.
export function currentHolder(projectId: number): AppSlotHolder | null {
  return slots.get(projectId)?.holder ?? null;
}

// Take the project's slot for `holder`, waiting behind whoever holds it in
// FIFO order if it is not free. Resolves with a release function once
// granted; call it exactly once - a second call, or one after the run was
// aborted, is a no-op. If `signal` fires before the slot is granted, the
// waiter is removed from the queue and the promise rejects with
// AppSlotAbortedError without ever touching the slot.
export function acquireAppSlot(projectId: number, holder: AppSlotHolder, signal?: AbortSignal): Promise<() => void> {
  const s = slotFor(projectId);
  const releaseFor = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release(projectId);
    };
  };
  if (!s.holder) {
    s.holder = holder;
    return Promise.resolve(releaseFor());
  }
  if (signal?.aborted) return Promise.reject(new AppSlotAbortedError());
  return new Promise((resolve, reject) => {
    const waiter: Waiter = {
      grant: () => {
        signal?.removeEventListener('abort', waiter.onAbort);
        s.holder = holder;
        resolve(releaseFor());
      },
      onAbort: () => {
        const idx = s.queue.indexOf(waiter);
        if (idx !== -1) s.queue.splice(idx, 1);
        tidy(projectId, s);
        reject(new AppSlotAbortedError());
      },
    };
    s.queue.push(waiter);
    signal?.addEventListener('abort', waiter.onAbort, { once: true });
  });
}

function release(projectId: number): void {
  const s = slots.get(projectId);
  if (!s) return;
  s.holder = null;
  const next = s.queue.shift();
  if (next) next.grant();
  else tidy(projectId, s);
}
