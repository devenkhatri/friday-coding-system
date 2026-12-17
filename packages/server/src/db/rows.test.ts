import { test } from 'vitest';
import assert from 'node:assert/strict';
import { db } from '../db.js';
import { TABLES, type TableName } from './rows.js';

// This test is the contract that keeps the row types honest whenever the schema
// changes: every table in TABLES must have exactly the columns SQLite actually
// has, and every table SQLite actually has must be listed in TABLES.

for (const table of Object.keys(TABLES) as TableName[]) {
  test(`TABLES.${table} matches PRAGMA table_info(${table})`, () => {
    const actual = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name).sort();
    const expected = [...TABLES[table]].sort();
    assert.deepEqual(actual, expected, `column mismatch for table "${table}"`);
  });
}

test('every table in the database is listed in TABLES', () => {
  const tables = (
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {
      name: string;
    }[]
  ).map(t => t.name);

  const known = new Set(Object.keys(TABLES));
  const unknown = tables.filter(t => !known.has(t));
  assert.deepEqual(unknown, [], `table(s) missing a row type in TABLES: ${unknown.join(', ')}`);
});
