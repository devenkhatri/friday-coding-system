// Parsing helpers for the extra stream shapes runClaude's processLine (claude.ts)
// learns for docs/task-chat-plan.md step 1: token-by-token deltas, emitted by the
// CLI with --include-partial-messages, and tool results. Kept out of claude.ts
// itself, which is already past this codebase's ~400-line guideline.

// One line of the CLI's --include-partial-messages stream: the raw Anthropic
// event, wrapped. Only the fields read here are named; the CLI sends more.
export interface StreamDeltaEvent {
  type?: unknown;
  index?: unknown;
  message?: { id?: unknown };
  delta?: { type?: unknown; text?: unknown };
}

// A piece of the agent's text as it types, keyed so it can be paired with the
// settled `text` event that follows it once the block is complete.
export interface TextDelta {
  turn: string;
  text: string;
}

// Tracks the message id a content_block_delta's `turn` key is built from - one
// instance per runClaude() call/handle, since a message id is only unique
// within its own stream, not globally. `message_start` is the CLI's own
// signal that a new message (and so a new id) has begun; every other
// stream_event shape (content_block_start/stop, message_stop, ...) carries no
// text and is ignored entirely - not emitted as a `text_delta`, not as `raw`.
export class MessageIdTracker {
  private currentId = '';

  // Returns the delta to emit for this stream_event line, or null when the
  // line updates the tracked id (message_start), is any other shape this
  // stage tab has no use for, or is a delta with no tracked id yet. The last
  // case is a real one, not just malformed input: on reattach after a server
  // restart mid-message, the out file resumes at a stored byte offset, so the
  // message_start that preceded it has already been consumed and will never
  // be seen again. Keying such a delta ':0' would give the coalescer a turn
  // the settled `text` event (keyed '<id>:0') can never supersede - it would
  // only ever flush on the timer, leaving an orphan bubble next to the
  // settled text - so it is dropped instead.
  onStreamEvent(ev: StreamDeltaEvent | undefined): TextDelta | null {
    if (!ev) return null;
    if (ev.type === 'message_start') {
      if (typeof ev.message?.id === 'string') this.currentId = ev.message.id;
      return null;
    }
    if (ev.type !== 'content_block_delta') return null;
    if (!this.currentId) return null;
    const delta = ev.delta;
    if (!delta || delta.type !== 'text_delta' || typeof delta.text !== 'string') return null;
    const index = typeof ev.index === 'number' ? ev.index : 0;
    return { turn: `${this.currentId}:${index}`, text: delta.text };
  }
}

const TOOL_RESULT_MAX = 4000;

// A tool result's text, truncated on the way in. Deliberately not the shared
// truncate() in util.ts: docs/task-chat-plan.md's stream contract fixes this
// exact marker (an ellipsis, not three dots) so a client can detect a cut
// result and offer to fetch the rest, rather than reusing util.ts's marker,
// which nothing downstream parses for meaning.
export function truncateToolResultText(text: string): string {
  return text.length > TOOL_RESULT_MAX ? `${text.slice(0, TOOL_RESULT_MAX)} …[truncated]` : text;
}
