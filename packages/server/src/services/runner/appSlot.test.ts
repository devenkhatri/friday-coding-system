import { test } from 'vitest';
import assert from 'node:assert/strict';
import { acquireAppSlot, currentHolder, AppSlotAbortedError, type AppSlotHolder } from './appSlot.js';

// The per-project app slot (docs/workflow-speed-plan.md, Phase 5): an
// in-memory semaphore of one, so two runs of the same project never boot the
// product for an `app: true` stage at the same time on this machine. These
// tests exercise the primitive on its own, without stage.ts or a real run row
// - a fresh, unique project id per test keeps them independent of each other.

let nextProjectId = 1;
const freshProjectId = (): number => nextProjectId++;

const holderOf = (runId: number, stageTitle = 'Verify in browser'): AppSlotHolder => ({
  runId,
  runNumber: runId,
  stageTitle,
});

test('a free slot is granted immediately, and nobody holds it once released', async () => {
  const projectId = freshProjectId();
  assert.equal(currentHolder(projectId), null, 'nothing holds the slot yet');

  const release = await acquireAppSlot(projectId, holderOf(1));
  assert.deepEqual(currentHolder(projectId), holderOf(1));

  release();
  assert.equal(currentHolder(projectId), null, 'released back to nobody');
});

test('a second acquirer waits until the first releases, and then holds the slot', async () => {
  const projectId = freshProjectId();
  const release1 = await acquireAppSlot(projectId, holderOf(1));

  let granted2 = false;
  const acquire2 = acquireAppSlot(projectId, holderOf(2)).then(release => {
    granted2 = true;
    return release;
  });

  // Give the second acquirer's promise every chance to resolve early; it must not.
  await Promise.race([acquire2.then(() => {}), new Promise(r => setTimeout(r, 20))]);
  assert.equal(granted2, false, 'the second acquirer must not be granted while the first still holds the slot');
  assert.deepEqual(currentHolder(projectId), holderOf(1));

  release1();
  const release2 = await acquire2;
  assert.equal(granted2, true);
  assert.deepEqual(currentHolder(projectId), holderOf(2), 'the slot passed straight to the second acquirer');

  release2();
  assert.equal(currentHolder(projectId), null);
});

test('waiters are granted the slot in the order they queued (FIFO), not the order they finish waiting', async () => {
  const projectId = freshProjectId();
  const release1 = await acquireAppSlot(projectId, holderOf(1));

  const order: number[] = [];
  const acquire2 = acquireAppSlot(projectId, holderOf(2)).then(release => {
    order.push(2);
    return release;
  });
  // Queue the third waiter only after the second is definitely queued behind
  // the first, so the queue order is 2 then 3.
  await new Promise(r => setTimeout(r, 5));
  const acquire3 = acquireAppSlot(projectId, holderOf(3)).then(release => {
    order.push(3);
    return release;
  });

  release1();
  const release2 = await acquire2;
  assert.deepEqual(order, [2], 'the second waiter is granted first, before the third has any chance to run');
  assert.deepEqual(currentHolder(projectId), holderOf(2));

  release2();
  const release3 = await acquire3;
  assert.deepEqual(order, [2, 3]);
  assert.deepEqual(currentHolder(projectId), holderOf(3));

  release3();
  assert.equal(currentHolder(projectId), null);
});

test('release is idempotent: calling it twice does not let a third acquirer skip the queue', async () => {
  const projectId = freshProjectId();
  const release1 = await acquireAppSlot(projectId, holderOf(1));

  let granted2 = false;
  const acquire2 = acquireAppSlot(projectId, holderOf(2)).then(release => {
    granted2 = true;
    return release;
  });

  release1();
  const release2 = await acquire2;
  assert.equal(granted2, true);
  assert.deepEqual(currentHolder(projectId), holderOf(2));

  // Calling the first release again must be a no-op: it must not hand the
  // slot to a third waiter out of turn, and must not disturb holder 2.
  let granted3 = false;
  const acquire3 = acquireAppSlot(projectId, holderOf(3)).then(release => {
    granted3 = true;
    return release;
  });
  release1();
  await Promise.race([acquire3.then(() => {}), new Promise(r => setTimeout(r, 20))]);
  assert.equal(granted3, false, 'a repeated release of an already-released holder must not free the current holder');
  assert.deepEqual(currentHolder(projectId), holderOf(2));

  release2();
  await acquire3;
  assert.equal(granted3, true);

  const release3 = await acquire3;
  release3();
  release3(); // idempotent here too - must not throw and must not double-free
});

test('aborting while waiting rejects promptly with AppSlotAbortedError, without ever taking the slot', async () => {
  const projectId = freshProjectId();
  const release1 = await acquireAppSlot(projectId, holderOf(1));

  const controller = new AbortController();
  const acquire2 = acquireAppSlot(projectId, holderOf(2), controller.signal);
  controller.abort();

  await assert.rejects(acquire2, AppSlotAbortedError);
  assert.deepEqual(currentHolder(projectId), holderOf(1), 'the aborted waiter never took the slot');

  // The slot must still work normally afterwards: releasing hands it to a
  // fresh, unaborted acquirer, not to the one that gave up.
  const acquire3 = acquireAppSlot(projectId, holderOf(3));
  release1();
  const release3 = await acquire3;
  assert.deepEqual(currentHolder(projectId), holderOf(3));
  release3();
});

test('an already-aborted signal rejects immediately when the slot is not free, without queueing', async () => {
  const projectId = freshProjectId();
  const release1 = await acquireAppSlot(projectId, holderOf(1));

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(acquireAppSlot(projectId, holderOf(2), controller.signal), AppSlotAbortedError);

  release1();
  assert.equal(currentHolder(projectId), null);
});
