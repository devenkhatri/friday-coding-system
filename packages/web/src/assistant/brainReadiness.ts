// Whether the server's warm Claude process - the assistant's brain - is ready
// to answer, and whether it is worth telling the person about it.
//
// A cold process takes 10 to 15 s to answer its first request, and nothing on
// screen used to say why, so the wait read as broken rather than as Friday
// getting ready. This polls GET /api/assistant/status?prewarm=1 (the ?prewarm=1
// also starts the warm-up if the brain is cold, so a poll and a nudge are the
// same request) until the talking brain reports ready, then stops - there is
// nothing left worth polling for once the answer would be fast.
//
// No React and no browser globals: time and the fetch itself arrive through an
// injected clock and effect, so a test can drive this at whatever speed it
// likes without waiting on a real network or a real setTimeout.

import type { AssistantBrainStatus } from '../api';

// 'unknown' is this UI's own state before the first status check has come
// back - never something the server reports - so a fresh tab shows nothing
// rather than guessing "cold" for a brain that might already be warm.
export type BrainStatus = 'unknown' | 'cold' | 'warming' | 'ready';

export interface BrainReadinessEffects {
  fetchStatus(): Promise<AssistantBrainStatus>;
  onChange(status: BrainStatus): void;
  now(): number;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

// Every 1.5 s at first - close enough that the pill feels live without hammering
// the server - and, once a cold start has clearly gone past the ordinary 10 to
// 15 s, backed off to every 5 s so a wedged or very slow process does not poll
// forever at the fast rate.
const POLL_MS = 1500;
const BACKOFF_AFTER_MS = 20_000;
const BACKOFF_MS = 5000;

export class BrainReadiness {
  private readonly fx: BrainReadinessEffects;
  private timer: number | null = null;
  private startedAt = 0;
  private running = false;

  constructor(fx: BrainReadinessEffects) {
    this.fx = fx;
  }

  // Begin polling, or restart it from the fast rate if a poll is already under
  // way. Called after every prewarm the app sends (desktop boot, panel open,
  // the wake word arming keep-warm) and again whenever the brain might have
  // gone cold behind this UI's back - a turn that failed, or the panel reopening
  // after the server's own 30-minute idle reaper could have run.
  start(): void {
    this.clearTimer();
    this.running = true;
    this.startedAt = this.fx.now();
    this.poll();
  }

  stop(): void {
    this.running = false;
    this.clearTimer();
  }

  private poll(): void {
    if (!this.running) return;
    this.fx
      .fetchStatus()
      .then(status => {
        if (!this.running) return;
        if (status.ready) {
          this.fx.onChange('ready');
          this.stop();
          return;
        }
        this.fx.onChange(status.talk === 'warming' ? 'warming' : 'cold');
        this.schedule();
      })
      .catch(() => {
        // A dropped request is not news about the brain - keep polling at
        // whatever rate was already in effect rather than guessing a status.
        if (this.running) this.schedule();
      });
  }

  private schedule(): void {
    const elapsed = this.fx.now() - this.startedAt;
    const delay = elapsed >= BACKOFF_AFTER_MS ? BACKOFF_MS : POLL_MS;
    this.timer = this.fx.setTimeout(() => this.poll(), delay);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    this.fx.clearTimeout(this.timer);
    this.timer = null;
  }
}
