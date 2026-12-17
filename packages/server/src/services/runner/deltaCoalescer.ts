// Coalesces a stage worker's text_delta events (docs/task-chat-plan.md step 1).
// The CLI writes one line per token with --include-partial-messages, far too
// fast to put each one on the SSE bus and the run file on its own - a stage tab
// wants to see the agent "typing", not a flood of single-character events.
// Deltas for the same `turn` are gathered for a short window and handed to the
// caller as one merged piece of text; the run file never sees a delta at all,
// only the settled `text` event that follows.

export interface CoalescedDelta {
  turn: string;
  text: string;
}

export interface DeltaCoalescerOptions {
  // How long to gather a turn's deltas before flushing on their own, absent a
  // settling event. Exposed for tests; production uses 100ms.
  windowMs?: number;
  onFlush: (delta: CoalescedDelta) => void;
}

const DEFAULT_WINDOW_MS = 100;

// One per stage worker handle: a turn's deltas merge into a single flush: the
// first delta in a burst starts the clock, later ones in the same burst just
// add to it. A different turn's deltas are buffered independently, so two
// turns interleaved - the model finishing one thought while streaming the
// start of the next - never mix into one event.
export class DeltaCoalescer {
  private readonly windowMs: number;
  private readonly onFlush: (delta: CoalescedDelta) => void;
  private readonly buffers = new Map<string, { text: string; timer: ReturnType<typeof setTimeout> }>();
  // Set by end(): a coalescer is for one attempt's handle, and once that
  // handle is gone nothing more should arm a timer or flush on its behalf - a
  // straggling delta the drain loop picks up after the process has already
  // exited must not emit for an attempt that has already finished.
  private closed = false;

  constructor(opts: DeltaCoalescerOptions) {
    this.windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
    this.onFlush = opts.onFlush;
  }

  // A text_delta event for `turn`: appended to its buffer, arming a flush
  // timer if one is not already running. A no-op once end() has closed this
  // coalescer.
  delta(turn: string, text: string): void {
    if (this.closed) return;
    const existing = this.buffers.get(turn);
    if (existing) {
      existing.text += text;
      return;
    }
    const timer = setTimeout(() => this.flush(turn), this.windowMs);
    this.buffers.set(turn, { text, timer });
  }

  // The settled event for `turn` (its complete `text`) is about to be
  // emitted: whatever is buffered for it is stale the instant that lands, so
  // flush it now, before the caller emits the settling event itself. A no-op
  // when nothing is buffered for this turn, or once end() has closed this
  // coalescer (its own final flush already happened).
  settle(turn: string): void {
    if (this.closed) return;
    this.flush(turn);
  }

  // The handle ended: nothing more will settle any turn still buffered, so
  // flush every one of them now rather than losing the last burst, then close
  // this coalescer so nothing arriving afterwards can reopen it.
  end(): void {
    for (const turn of [...this.buffers.keys()]) this.flush(turn);
    this.closed = true;
  }

  private flush(turn: string): void {
    const buf = this.buffers.get(turn);
    if (!buf) return;
    clearTimeout(buf.timer);
    this.buffers.delete(turn);
    this.onFlush({ turn, text: buf.text });
  }
}
