import { test } from 'vitest';
import assert from 'node:assert/strict';
import { MessageIdTracker } from './claudeStreamEvents.js';

// Fix round 1, finding 2. A content_block_delta seen before any message_start
// is a real case, not just a malformed line: on reattach after a server
// restart mid-message, the out file resumes at a stored byte offset, so the
// message_start that preceded it has already been consumed and will never be
// seen again. Returning a delta keyed ':0' there gives the coalescer a turn
// the settled `text` event (keyed '<id>:0') can never supersede - it only
// flushes on the timer, leaving an orphan bubble next to the settled text.

test('a content_block_delta before any message_start produces no delta (nothing to key it to)', () => {
  const tracker = new MessageIdTracker();

  const delta = tracker.onStreamEvent({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'orphaned' },
  });

  assert.equal(delta, null);
});

test('a content_block_delta after message_start still produces a delta keyed to that message', () => {
  const tracker = new MessageIdTracker();
  tracker.onStreamEvent({ type: 'message_start', message: { id: 'msg_1' } });

  const delta = tracker.onStreamEvent({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'hi' },
  });

  assert.deepEqual(delta, { turn: 'msg_1:0', text: 'hi' });
});

test('deltas resume keying to a later message_start once one finally arrives', () => {
  const tracker = new MessageIdTracker();

  assert.equal(
    tracker.onStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lost' } }),
    null,
  );

  tracker.onStreamEvent({ type: 'message_start', message: { id: 'msg_2' } });
  const delta = tracker.onStreamEvent({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'kept' },
  });

  assert.deepEqual(delta, { turn: 'msg_2:0', text: 'kept' });
});
