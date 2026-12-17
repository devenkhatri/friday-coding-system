import type { SQLInputValue } from 'node:sqlite';
import { db } from './connection.js';
import type { TableName, TableRows } from './rows.js';

// ---------- tiny helpers ----------

type Row = Record<string, unknown>;

export function one<T = Row>(sql: string, ...params: SQLInputValue[]): T | null {
  return (db.prepare(sql).get(...params) as T | undefined) ?? null;
}

export function many<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}

export function run(
  sql: string,
  ...params: SQLInputValue[]
): { lastInsertRowid: number | bigint; changes: number | bigint } {
  return db.prepare(sql).run(...params);
}

// insert() and update() build their SQL from the keys of the object they are
// given, so those keys must never be able to come from request input. Typing the
// object as a Partial of the table's row interface makes a column name that is
// not a real column of that table a compile error, and a misspelled one too.

// Every column in TableRows is a string, a number, or one of those or null, which
// is a subset of SQLInputValue - safe to assert per-value below.
export function insert<T extends TableName>(table: T, row: Partial<TableRows[T]>): number {
  const obj = row as Row;
  const keys = Object.keys(obj);
  const res = run(
    `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
    ...keys.map(k => obj[k] as SQLInputValue),
  );
  return Number(res.lastInsertRowid);
}

export function update<T extends TableName>(table: T, id: number, patch: Partial<TableRows[T]>): void {
  const obj = patch as Row;
  const keys = Object.keys(obj);
  if (!keys.length) return;
  run(
    `UPDATE ${table} SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`,
    ...keys.map(k => obj[k] as SQLInputValue),
    id,
  );
}

export function getSetting(key: string): string | null {
  return one<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  run(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    value,
  );
}

export const parseJson = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

// SQLite has no savepoints in play here, so a transaction nested inside another
// joins the outer one rather than starting a second: callers such as
// importProject and importTask each wrap their own work in transaction()
// without knowing whether the other is already in one, and a real BEGIN inside
// an open transaction would error. The depth counter tracks how many calls are
// currently in flight; only the outermost (depth 0 on entry) issues BEGIN,
// COMMIT or ROLLBACK. An inner call that throws propagates the error up without
// touching the transaction state - it is the outer call's BEGIN that the
// ROLLBACK undoes, so only the outermost frame still on the stack when the
// error reaches it may roll back. If an outer callback catches an inner throw
// and returns normally, the whole transaction - inner writes included - commits.
let depth = 0;

export function transaction<T>(fn: () => T): T {
  const outermost = depth === 0;
  if (outermost) db.exec('BEGIN');
  depth++;
  try {
    const result = fn();
    depth--;
    if (outermost) db.exec('COMMIT');
    return result;
  } catch (err) {
    depth--;
    if (outermost) db.exec('ROLLBACK');
    throw err;
  }
}
