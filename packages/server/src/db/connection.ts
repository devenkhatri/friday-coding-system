import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DB_FILE, ensureDirs } from '../env.js';

// SQLite via the built-in node:sqlite driver (no native dependency).
// The schema is written to survive a later move to Postgres: plain integer PKs,
// ISO-8601 text timestamps, JSON columns as TEXT.

// A database a test may empty: the in-memory one, or a throwaway under the
// system temp directory - which is exactly what src/test/setup.ts creates.
export function isDisposableDb(file: string): boolean {
  if (file === ':memory:') return true;
  const resolved = path.resolve(file);
  const tmps = [os.tmpdir()];
  try {
    tmps.push(fs.realpathSync(os.tmpdir()));
  } catch {
    /* tmpdir may not resolve; the raw form still counts */
  }
  return tmps.some(t => resolved.startsWith(path.resolve(t) + path.sep));
}

// A test run that opens this machine's real database is not a test; it is data
// loss with a green checkmark. src/test/setup.ts redirects FRIDAY_DB_FILE at
// :memory:, but it is wired in through packages/server/vitest.config.ts - so
// `vitest run <path>` from the repo root loads neither, DB_FILE falls back to
// data/friday.db, and runner.check.test.ts empties eleven tables of it in
// beforeEach. That is not hypothetical: it is how this instance lost its
// projects, tickets and run history. The fallback is the bug, so refuse it.
export function assertTestDbIsDisposable(file: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!env.VITEST || isDisposableDb(file)) return;
  throw new Error(
    [
      `Refusing to open the real database from a test run: ${file}`,
      'Tests must run through the workspace config that redirects them - use',
      '  npm run test -w @friday/server',
      'rather than vitest from the repo root, or set FRIDAY_DB_FILE yourself.',
    ].join('\n'),
  );
}

assertTestDbIsDisposable(DB_FILE);
ensureDirs();

export const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
