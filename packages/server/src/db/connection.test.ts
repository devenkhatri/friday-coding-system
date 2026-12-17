import { test } from 'vitest';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { assertTestDbIsDisposable, isDisposableDb } from './connection.js';

// src/test/setup.ts points the tests at a throwaway database, but it reaches them
// only through packages/server/vitest.config.ts. Run vitest from the repo root and
// neither is loaded, DB_FILE falls back to this machine's data/friday.db, and the
// suites that empty tables in beforeEach empty that one. These are the guard that
// turns the fallback into an error.

const REAL = path.join(process.cwd(), 'data', 'friday.db');

test('the in-memory and temp-directory databases are disposable', () => {
  assert.equal(isDisposableDb(':memory:'), true);
  assert.equal(isDisposableDb(path.join(os.tmpdir(), 'friday-test-abc', 'friday.db')), true);
});

test('a database anywhere else is not, whatever it is called', () => {
  assert.equal(isDisposableDb(REAL), false);
  // The name is not the test - a file called friday-test.db in the repo is still
  // in the repo, and the suites would empty it just as thoroughly.
  assert.equal(isDisposableDb(path.join(process.cwd(), 'friday-test.db')), false);
});

test('under a test runner, opening a real database throws and names the way out', () => {
  assert.throws(
    () => assertTestDbIsDisposable(REAL, { VITEST: 'true' }),
    (err: Error) =>
      /Refusing to open the real database/.test(err.message) && /npm run test -w @friday\/server/.test(err.message),
  );
});

test('the redirected database a test is meant to use passes', () => {
  assertTestDbIsDisposable(':memory:', { VITEST: 'true' });
  assertTestDbIsDisposable(path.join(os.tmpdir(), 'friday-test-xyz.db'), { VITEST: 'true' });
});

test('outside a test runner the guard says nothing - this is how Friday itself opens it', () => {
  assertTestDbIsDisposable(REAL, {});
});
