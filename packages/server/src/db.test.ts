import { test } from 'vitest';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateSchema } from './db.js';

// Simulates a friday.db created before workflow_id/repo_id existed on tasks,
// to make sure ensureColumn actually upgrades an old database in place.
function oldSchemaDb(): DatabaseSync {
  const database = new DatabaseSync(':memory:');
  database.exec(`
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'backlog'
    );
  `);
  database.exec(`INSERT INTO tasks (title) VALUES ('pre-existing task')`);
  return database;
}

test('migrateSchema adds workflow_id to a pre-existing tasks table and creates task_repos', () => {
  const database = oldSchemaDb();
  migrateSchema(database);

  const cols = (database.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map(c => c.name);
  assert.ok(cols.includes('workflow_id'));
  // repo_id moved to the task_repos join table; tasks no longer carries it.
  assert.ok(!cols.includes('repo_id'));

  // The task_repos join table must exist after migration.
  const tables = (
    database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
  ).map(t => t.name);
  assert.ok(tables.includes('task_repos'));

  // The pre-existing row survives the migration with the new column defaulted to null.
  const row = database.prepare('SELECT * FROM tasks WHERE title = ?').get('pre-existing task') as any;
  assert.equal(row.workflow_id, null);
});

test('migrateSchema adds task_deps and tasks.plan_session_id to a pre-existing database', () => {
  const database = oldSchemaDb();
  migrateSchema(database);

  const tables = (
    database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
  ).map(t => t.name);
  assert.ok(tables.includes('task_deps'));

  const cols = (database.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map(c => c.name);
  assert.ok(cols.includes('plan_session_id'));
  const row = database.prepare('SELECT * FROM tasks WHERE title = ?').get('pre-existing task') as any;
  assert.equal(row.plan_session_id, null);

  // An edge actually stores and reads back through the new table (a second task
  // with no FK to plan_sessions, since this synthetic old database never had one).
  database.prepare(`INSERT INTO task_deps (task_id, depends_on_id, reason) VALUES (1, 1, 'overlap')`).run();
  const dep = database.prepare('SELECT * FROM task_deps').get() as any;
  assert.equal(dep.task_id, 1);
  assert.equal(dep.depends_on_id, 1);
  assert.equal(dep.reason, 'overlap');

  // Running it again must not throw (CREATE TABLE IF NOT EXISTS / ALTER TABLE ADD
  // COLUMN on an already-migrated database).
  assert.doesNotThrow(() => migrateSchema(database));
});

test('migrateSchema adds questions to a plan_messages table from before suggested answers', () => {
  const database = new DatabaseSync(':memory:');
  database.exec(`
    CREATE TABLE plan_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  database.exec(
    `INSERT INTO plan_messages (session_id, role, content, created_at) VALUES (1, 'assistant', 'a reply', '2026-01-01')`,
  );
  migrateSchema(database);

  // An existing reply keeps its text and simply offers no options.
  const row = database.prepare('SELECT * FROM plan_messages').get() as any;
  assert.equal(row.content, 'a reply');
  assert.equal(row.questions, null);
  // Task #69: injected also has to backfill onto a table from before it existed.
  assert.equal(row.injected, 0);
});

test('migrateSchema teaches an old projects/repos pair about folders and GitHub', () => {
  const database = new DatabaseSync(':memory:');
  database.exec(`
    CREATE TABLE projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, dir TEXT NOT NULL);
    CREATE TABLE repos (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, name TEXT NOT NULL,
      path TEXT NOT NULL, default_branch TEXT NOT NULL, has_remote INTEGER NOT NULL DEFAULT 0
    );
  `);
  database.exec(`INSERT INTO projects (name, dir) VALUES ('Old', 'Old')`);
  database.exec(`INSERT INTO repos (project_id, name, path, default_branch) VALUES (1, 'web', '/tmp/web', 'main')`);
  migrateSchema(database);

  // A project from before the folder option keeps its default slot (null root_path),
  // and a repo added by path stays a plain local repo that is never synced.
  const project = database.prepare('SELECT * FROM projects').get() as any;
  assert.equal(project.root_path, null);
  const repo = database.prepare('SELECT * FROM repos').get() as any;
  assert.equal(repo.path, '/tmp/web');
  assert.equal(repo.full_name, null);
  assert.equal(repo.source, 'local');
  assert.equal(repo.is_reference, 0);
});

test('migrateSchema adds injected to a pre-existing chat_messages table, defaulted to 0', () => {
  const database = new DatabaseSync(':memory:');
  database.exec(`
    CREATE TABLE chat_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, name TEXT NOT NULL);
    CREATE TABLE chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  database.exec(`INSERT INTO chat_sessions (project_id, name) VALUES (1, 'Old chat')`);
  database.exec(
    `INSERT INTO chat_messages (session_id, role, content, created_at) VALUES (1, 'user', 'hi', '2026-01-01')`,
  );
  migrateSchema(database);

  const cols = (database.prepare('PRAGMA table_info(chat_messages)').all() as { name: string }[]).map(c => c.name);
  assert.ok(cols.includes('injected'));
  // A message from before the column existed reads as not injected, same as any
  // ordinary turn-starting message today.
  const row = database.prepare('SELECT * FROM chat_messages').get() as any;
  assert.equal(row.injected, 0);
});

test('migrateSchema is a no-op when the columns already exist', () => {
  const database = oldSchemaDb();
  migrateSchema(database);
  // Running it again must not throw (ALTER TABLE ADD COLUMN would fail on a duplicate column).
  assert.doesNotThrow(() => migrateSchema(database));
});
