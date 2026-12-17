<!-- friday-map covers=packages/server/src/db.ts,packages/server/src/db/ synced=2c211571088d16c1ce05eaf57ab1966a61194ac9 -->
# Server: database and migrations

SQLite via `node:sqlite`, opened once. This is the only layer allowed to touch the database file directly - every other module reads and writes through `insert`/`update`/`one`/`many`/`run` from here. Its lifecycle: the schema applies once at boot, migrations run once each (ever) per database file, and every later boot is just opening the same file.

## Files

- `db.ts` - a 32-line assembly point: opens the database, applies the schema, runs migrations, re-exports the query helpers. Nothing else should import `db/` submodules directly.
- `db/connection.ts` - the file path, pragmas, the `DatabaseSync` handle, and the guard that refuses to open the real database from a test run.
- `db/schema.ts` - the `SCHEMA` string: every table as `CREATE TABLE IF NOT EXISTS`, applied once via `applySchema()`.
- `db/migrations.ts` - the ordered, recorded list of changes to an existing database. `MIGRATIONS` is `{ id, description, up }[]`; `runMigrations()` creates `schema_migrations` (`id TEXT PRIMARY KEY, applied_at TEXT NOT NULL`) and applies every migration whose id is not yet recorded, each in its own transaction. `addColumn(id, description, table, column, decl)` is the idempotent helper most entries use. `0043-runs-scope-workspace` is the one migration that widens a column (drops a `NOT NULL` constraint) using `ensureColumn()` plus a rename/re-add/copy/drop dance, since SQLite has no `ALTER TABLE ... DROP NOT NULL`.
- `db/helpers.ts` - `one`, `many`, `run`, `insert<T>(table, row)`, `update<T>(table, id, patch)`, `getSetting`, `setSetting`, `parseJson<T>(value, fallback)`.
- `db/rows.ts` - one TypeScript interface per table (`UserRow`, `TaskRow`, `RunRow`, ...), matching column names and nullability exactly; `TABLES` maps a table name to its column tuple, `TableRows` maps it to its row interface.
- `db/legacy.ts` - `migrateLegacyState()`, the one-time import from the pre-database PoC JSON store.
- `db/rows.test.ts` - the drift test: for every table in `TABLES`, asserts the column list matches `PRAGMA table_info(<table>)` exactly, and that every table SQLite actually has is listed in `TABLES`.

## How it fits

Called by every service in `packages/server/src/services/` and by `auth.ts`/`sse.ts`; `db.ts` is imported nowhere near `routes/` directly (routes go through services).
`insert`/`update` are typed against `TableRows[T]`, so a column name that does not exist on that table is a compile error - a column name can never come from request input.
Owns every table in `db/schema.ts`; emits no events itself (callers call `emitState` after a write).

## Rules

- Add a migration entry rather than editing `SCHEMA` for an existing table: append a new, never-reused id to `MIGRATIONS` in `db/migrations.ts`. Never renumber, reorder, or reword an id that has already shipped - it is the only record a database keeps of what has been done to it.
- Update `db/rows.ts` whenever a column changes; `db/rows.test.ts` fails the build otherwise.
- A TEXT column holding JSON stays typed as `string` on the row interface; `parseJson<T>` in `db/helpers.ts` is the one place that parses it, returning a fallback on a parse failure instead of throwing.
- A schema change for a brand-new table only needs `db/schema.ts` and `db/rows.ts`; a schema change for an existing table always needs a migration too, since `CREATE TABLE IF NOT EXISTS` does not add columns to a table that already exists.
