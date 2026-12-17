import type { DatabaseSync } from 'node:sqlite';
import { db } from './db/connection.js';
import { applySchema } from './db/schema.js';
import { runMigrations } from './db/migrations.js';

// The database, assembled. Importing this module opens the file, applies the
// schema and brings it up to date, in that order, so anything that imports
// './db.js' gets a database that is ready to query. The pieces live in ./db/:
//
//   db/connection.ts  the file, the pragmas, the DatabaseSync handle
//   db/schema.ts      SCHEMA (every CREATE TABLE IF NOT EXISTS) and applySchema()
//   db/migrations.ts  the ordered, recorded list of changes to an existing database
//   db/helpers.ts     one/many/run/insert/update/getSetting/setSetting/parseJson/transaction
//   db/rows.ts        one TypeScript interface per table, and TABLES/TableRows
//   db/legacy.ts      the one-time import from the pre-database PoC JSON store

applySchema();
runMigrations();

export { db };
export { one, many, run, insert, update, getSetting, setSetting, parseJson, transaction } from './db/helpers.js';
export { migrateLegacyState } from './db/legacy.js';

/**
 * Bring `database` up to the current schema. Kept as the name and signature the
 * rest of the tree (and db.test.ts) already uses; the work now lives in
 * db/migrations.ts, which also records what it applied.
 */
export function migrateSchema(database: DatabaseSync = db): void {
  runMigrations(database);
}
