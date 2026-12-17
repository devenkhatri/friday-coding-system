import { test } from 'vitest';
import assert from 'node:assert/strict';
import { register, release, isLive, send, interrupt, liveRoles, type LiveHandle } from './liveSession.js';

function stubHandle(overrides: Partial<LiveHandle> = {}): LiveHandle {
  return { pid: 123, send: () => true, interrupt: () => true, ...overrides };
}

test('a registered surface reports live, release clears it, and a second release is a no-op', () => {
  register('run', 1, 'implementer', stubHandle());
  assert.equal(isLive('run', 1, 'implementer'), true);

  release('run', 1, 'implementer');
  assert.equal(isLive('run', 1, 'implementer'), false);

  assert.doesNotThrow(() => release('run', 1, 'implementer'));
});

test('two roles under one id are addressed independently and both show up in liveRoles', () => {
  register('run', 2, 'implementer', stubHandle());
  register('run', 2, 'tester', stubHandle());

  assert.equal(isLive('run', 2, 'implementer'), true);
  assert.equal(isLive('run', 2, 'tester'), true);
  assert.deepEqual(liveRoles('run', 2).sort(), ['implementer', 'tester']);

  release('run', 2, 'tester');
  assert.equal(isLive('run', 2, 'implementer'), true);
  assert.equal(isLive('run', 2, 'tester'), false);
  assert.deepEqual(liveRoles('run', 2), ['implementer']);
});

test('release without a role clears every role under that id', () => {
  register('run', 3, 'implementer', stubHandle());
  register('run', 3, 'tester', stubHandle());

  release('run', 3);

  assert.equal(isLive('run', 3), false);
  assert.deepEqual(liveRoles('run', 3), []);
});

test('a steerable:false registration refuses send and interrupt and reports not live', () => {
  const handle = stubHandle();
  register('plan', 4, 'main', handle, { steerable: false });

  assert.equal(isLive('plan', 4, 'main'), false);
  assert.equal(isLive('plan', 4), false);
  assert.equal(send('plan', 4, 'main', 'hello'), false);
  assert.equal(interrupt('plan', 4, 'main'), false);
  assert.deepEqual(liveRoles('plan', 4), []);
});

test('send and interrupt return false rather than throwing for an unknown surface, id, or role', () => {
  register('chat', 5, 'main', stubHandle());

  assert.equal(send('run', 5, 'main', 'hi'), false);
  assert.equal(send('chat', 999, 'main', 'hi'), false);
  assert.equal(send('chat', 5, 'other', 'hi'), false);
  assert.equal(interrupt('chat', 5, 'other'), false);
});

test('a handle whose send returns false propagates false', () => {
  register('chat', 6, 'main', stubHandle({ send: () => false }));
  assert.equal(send('chat', 6, 'main', 'hi'), false);
});

test('a handle that throws is treated as not sendable rather than crashing the caller', () => {
  register(
    'chat',
    7,
    'main',
    stubHandle({
      send: () => {
        throw new Error('stdin gone');
      },
      interrupt: () => {
        throw new Error('stdin gone');
      },
    }),
  );

  assert.equal(send('chat', 7, 'main', 'hi'), false);
  assert.equal(interrupt('chat', 7, 'main'), false);
});
