import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseFormat, assertTaskBundle, assertProjectBundle, instanceId } from './bundle.js';

// The format tag is the first thing any import checks, before anything inside
// the file is trusted: a reader accepts any minor of its own major (a missing
// field already reads as empty everywhere else in this package) and refuses a
// different major outright, naming both versions so the refusal is legible.

test('parseFormat reads a bare major as minor 0, and any explicit minor as itself', () => {
  assert.deepEqual(parseFormat('friday.task/1'), { family: 'friday.task', major: 1, minor: 0 });
  assert.deepEqual(parseFormat('friday.task/1.0'), { family: 'friday.task', major: 1, minor: 0 });
  assert.deepEqual(parseFormat('friday.task/1.1'), { family: 'friday.task', major: 1, minor: 1 });
  assert.deepEqual(parseFormat('friday.project/2.7'), { family: 'friday.project', major: 2, minor: 7 });
  assert.equal(parseFormat('something/else'), null);
  assert.equal(parseFormat(undefined), null);
  assert.equal(parseFormat(42), null);
});

test('assertTaskBundle accepts 1.0, 1.1 and 1.7 - any minor of the same major', () => {
  for (const format of ['friday.task/1', 'friday.task/1.1', 'friday.task/1.7']) {
    const bundle = assertTaskBundle({ format, task: { title: 'x' } });
    assert.equal(bundle.format, format);
  }
});

test('assertTaskBundle refuses a different major, naming both versions', () => {
  assert.throws(
    () => assertTaskBundle({ format: 'friday.task/2.0' }),
    /this file is a friday\.task\/2 export; this Friday reads friday\.task\/1/,
  );
});

test('assertTaskBundle refuses a foreign file the same way a missing tag does', () => {
  assert.throws(() => assertTaskBundle({ hello: 'world' }), /this file is not a Friday task export/);
  assert.throws(() => assertTaskBundle({ format: 'something/else' }), /this file is not a Friday task export/);
});

test('assertTaskBundle refuses a project export, not just a foreign file', () => {
  assert.throws(
    () => assertTaskBundle({ format: 'friday.project/1.1', project: {} }),
    /this file is not a Friday task export/,
  );
});

test('assertProjectBundle mirrors assertTaskBundle for its own family', () => {
  const bundle = assertProjectBundle({ format: 'friday.project/1.1', project: { name: 'x' } });
  assert.equal(bundle.format, 'friday.project/1.1');
  assert.throws(
    () => assertProjectBundle({ format: 'friday.project/2' }),
    /this file is a friday\.project\/2 export; this Friday reads friday\.project\/1/,
  );
  assert.throws(
    () => assertProjectBundle({ format: 'friday.task/1.1', task: {} }),
    /this file is not a Friday project export/,
  );
});

test('instanceId mints a uuid once and every later call agrees', () => {
  const first = instanceId();
  const second = instanceId();
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});
