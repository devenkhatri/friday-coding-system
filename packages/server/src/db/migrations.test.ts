import { test } from 'vitest';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, runMigrations } from './migrations.js';
import { applySchema } from './schema.js';

function ids(database: DatabaseSync): string[] {
  // rowid order is insertion order, so this is the order they actually ran in.
  return (database.prepare('SELECT id FROM schema_migrations ORDER BY rowid').all() as { id: string }[]).map(r => r.id);
}

function runsColumns(database: DatabaseSync): { name: string; notnull: number; dflt_value: string | null }[] {
  return database.prepare('PRAGMA table_info(runs)').all() as {
    name: string;
    notnull: number;
    dflt_value: string | null;
  }[];
}

test('every migration id is unique and the list is in ascending id order', () => {
  const list = MIGRATIONS.map(m => m.id);
  assert.equal(new Set(list).size, list.length, 'duplicate migration id');
  assert.deepEqual(list, [...list].sort(), 'migrations are not in ascending id order');
});

test('a fresh database records every migration, in order', () => {
  const database = new DatabaseSync(':memory:');
  applySchema(database);
  runMigrations(database);

  assert.deepEqual(
    ids(database),
    MIGRATIONS.map(m => m.id),
  );
  const row = database.prepare('SELECT applied_at FROM schema_migrations LIMIT 1').get() as { applied_at: string };
  assert.ok(row.applied_at.length > 0);
});

test('a database from an older shape gains the columns it is missing', () => {
  const database = new DatabaseSync(':memory:');
  // tasks as it looked before workflow_id, hold_run and plan_session_id existed,
  // and while repo_id was still a single FK on the task itself.
  database.exec(`
    CREATE TABLE repos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      default_branch TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      repo_id INTEGER,
      status TEXT NOT NULL DEFAULT 'backlog'
    );
  `);
  database.exec(`INSERT INTO repos (project_id, name, path, default_branch) VALUES (1, 'web', '/tmp/web', 'main')`);
  database.exec(`INSERT INTO tasks (title, repo_id) VALUES ('pre-existing task', 1)`);
  runMigrations(database);

  const cols = (database.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map(c => c.name);
  assert.ok(cols.includes('workflow_id'));
  assert.ok(cols.includes('hold_run'));
  assert.ok(cols.includes('plan_session_id'));
  // repo_id moved to the task_repos join table, carrying its value with it.
  assert.ok(!cols.includes('repo_id'));
  const links = database.prepare('SELECT task_id, repo_id FROM task_repos').all() as {
    task_id: number;
    repo_id: number;
  }[];
  assert.deepEqual(
    links.map(l => [l.task_id, l.repo_id]),
    [[1, 1]],
  );
  // The repos table this old database did have picks up its GitHub columns.
  const repoCols = (database.prepare('PRAGMA table_info(repos)').all() as { name: string }[]).map(c => c.name);
  assert.ok(repoCols.includes('full_name'));
  assert.ok(repoCols.includes('is_reference'));

  // The row itself survives, with the new columns on their defaults.
  const row = database.prepare('SELECT * FROM tasks WHERE title = ?').get('pre-existing task') as {
    workflow_id: number | null;
    hold_run: number;
  };
  assert.equal(row.workflow_id, null);
  assert.equal(row.hold_run, 0);

  // Everything ran, including the migrations whose tables this database has never
  // had: a table that does not exist needs no column added to it.
  assert.equal(ids(database).length, MIGRATIONS.length);
});

test('running the migrations a second time changes nothing', () => {
  const database = new DatabaseSync(':memory:');
  applySchema(database);
  runMigrations(database);
  const first = database.prepare('SELECT id, applied_at FROM schema_migrations ORDER BY rowid').all();

  assert.doesNotThrow(() => runMigrations(database));
  const second = database.prepare('SELECT id, applied_at FROM schema_migrations ORDER BY rowid').all();
  assert.deepEqual(second, first);
});

test('0035 backfills default_workflow_id to the Feature workflow, leaves a project without one at null, leaves an already-set value untouched, and is a no-op run twice', () => {
  const database = new DatabaseSync(':memory:');
  applySchema(database);
  runMigrations(database);

  const now = '2026-01-01T00:00:00.000Z';
  // Project 1: a Feature workflow and an alphabetically-earlier Bugfix, no default set yet.
  database.exec(`INSERT INTO projects (id, name, dir, created_at) VALUES (1, 'A', 'a', '${now}')`);
  database.exec(`
    INSERT INTO workflows (id, project_id, name, description, definition, created_at) VALUES
      (1, 1, 'Bugfix', '', '{}', '${now}'),
      (2, 1, 'Feature', '', '{}', '${now}')
  `);
  // Project 2: no Feature workflow at all.
  database.exec(`INSERT INTO projects (id, name, dir, created_at) VALUES (2, 'B', 'b', '${now}')`);
  database.exec(
    `INSERT INTO workflows (id, project_id, name, description, definition, created_at) VALUES (3, 2, 'Bugfix', '', '{}', '${now}')`,
  );
  // Project 3: already has a default (set by a human, or an earlier run), which must survive.
  database.exec(`INSERT INTO projects (id, name, dir, created_at) VALUES (3, 'C', 'c', '${now}')`);
  database.exec(
    `INSERT INTO workflows (id, project_id, name, description, definition, created_at) VALUES (4, 3, 'Feature', '', '{}', '${now}')`,
  );
  database.exec(`UPDATE projects SET default_workflow_id = 999 WHERE id = 3`);

  const migration = MIGRATIONS.find(m => m.id === '0039-projects-default-workflow')!;
  const defaultOf = (id: number) =>
    (
      database.prepare('SELECT default_workflow_id FROM projects WHERE id = ?').get(id) as {
        default_workflow_id: number | null;
      }
    ).default_workflow_id;

  migration.up(database);
  assert.equal(defaultOf(1), 2, 'backfilled to Feature, not the alphabetically-first Bugfix');
  assert.equal(defaultOf(2), null, 'a project without a Feature workflow stays null');
  assert.equal(defaultOf(3), 999, 'an already-set value is left untouched');

  migration.up(database);
  assert.equal(defaultOf(1), 2, 'running it again changes nothing');
  assert.equal(defaultOf(2), null, 'running it again changes nothing');
  assert.equal(defaultOf(3), 999, 'running it again changes nothing');
});

test('0040 adds a nullable lessons.category column and its index, and is a no-op when they already exist', () => {
  const database = new DatabaseSync(':memory:');
  applySchema(database);
  runMigrations(database);

  const cols = () => (database.prepare('PRAGMA table_info(lessons)').all() as { name: string }[]).map(c => c.name);
  const indexNames = () =>
    (database.prepare('PRAGMA index_list(lessons)').all() as { name: string }[]).map(i => i.name);

  assert.ok(cols().includes('category'));
  assert.ok(indexNames().includes('idx_lessons_category'));

  const migration = MIGRATIONS.find(m => m.id === '0040-lessons-category')!;
  assert.doesNotThrow(() => migration.up(database));
  assert.ok(cols().includes('category'));
  assert.ok(indexNames().includes('idx_lessons_category'));
});

test('0040 does nothing to a database that has no lessons table', () => {
  const database = new DatabaseSync(':memory:');
  const migration = MIGRATIONS.find(m => m.id === '0040-lessons-category')!;
  assert.doesNotThrow(() => migration.up(database));
});

test('an entry already recorded is not run again', () => {
  const database = new DatabaseSync(':memory:');
  applySchema(database);
  runMigrations(database);

  // Pretend a later migration exists and has already been applied: it must not run.
  let ran = false;
  MIGRATIONS.push({ id: '9999-probe', description: 'test only', up: () => (ran = true) });
  try {
    database
      .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
      .run('9999-probe', '2026-01-01T00:00:00.000Z');
    runMigrations(database);
    assert.equal(ran, false);
  } finally {
    MIGRATIONS.pop();
  }
});

test('0043 makes runs.repo_id nullable, adds scope and workspace, and keeps every run and child row intact', () => {
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  // The pre-migration shape: repo_id is still a required FK, and questions is a
  // child table that cascades on runs(id) the same way it does in schema.ts.
  database.exec(`
    CREATE TABLE runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      project_id INTEGER NOT NULL,
      repo_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      started_at TEXT NOT NULL
    );
    CREATE TABLE questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      question TEXT NOT NULL
    );
  `);
  database.exec(`
    INSERT INTO runs (id, task_id, project_id, repo_id, status, started_at) VALUES
      (1, 1, 1, 10, 'running', '2026-01-01T00:00:00.000Z'),
      (2, 1, 1, 20, 'running', '2026-01-01T00:00:00.000Z')
  `);
  database.exec(`
    INSERT INTO questions (id, run_id, question) VALUES
      (1, 1, 'what should run 1 do?'),
      (2, 2, 'what should run 2 do?')
  `);

  const migration = MIGRATIONS.find(m => m.id === '0043-runs-scope-workspace')!;
  migration.up(database);

  const cols = runsColumns(database);
  assert.ok(!cols.some(c => c.name === 'repo_id_required'), 'the swap column must not survive the migration');
  const repoId = cols.find(c => c.name === 'repo_id')!;
  assert.equal(repoId.notnull, 0, 'repo_id must now accept null');
  const scope = cols.find(c => c.name === 'scope')!;
  assert.equal(scope.notnull, 1);
  assert.equal(scope.dflt_value, "'repo'");
  assert.ok(cols.some(c => c.name === 'workspace'));

  // Both runs kept their original repo_id, and picked up the 'repo' default for scope.
  // node:sqlite rows come back with a null prototype, so spread them into plain
  // objects before comparing against the literals below.
  assert.deepEqual(
    database
      .prepare('SELECT id, repo_id, scope FROM runs ORDER BY id')
      .all()
      .map(r => ({ ...r })),
    [
      { id: 1, repo_id: 10, scope: 'repo' },
      { id: 2, repo_id: 20, scope: 'repo' },
    ],
  );

  // The child rows survived: the column swap never dropped or recreated the runs
  // table itself, so their ON DELETE CASCADE never fired.
  assert.equal((database.prepare('SELECT COUNT(*) AS n FROM questions').get() as { n: number }).n, 2);

  // repo_id genuinely accepts null now.
  assert.doesNotThrow(() =>
    database.exec(
      `INSERT INTO runs (task_id, project_id, repo_id, status, started_at) VALUES (1, 1, NULL, 'running', '2026-01-01T00:00:00.000Z')`,
    ),
  );
});

test('running 0043 a second time changes nothing', () => {
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  database.exec(`
    CREATE TABLE runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      project_id INTEGER NOT NULL,
      repo_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      started_at TEXT NOT NULL
    );
    CREATE TABLE questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      question TEXT NOT NULL
    );
  `);
  database.exec(
    `INSERT INTO runs (id, task_id, project_id, repo_id, status, started_at) VALUES (1, 1, 1, 10, 'running', '2026-01-01T00:00:00.000Z')`,
  );
  database.exec(`INSERT INTO questions (id, run_id, question) VALUES (1, 1, 'q1')`);

  const migration = MIGRATIONS.find(m => m.id === '0043-runs-scope-workspace')!;
  migration.up(database);
  const colsAfterFirst = runsColumns(database);
  const rowsAfterFirst = database.prepare('SELECT id, repo_id, scope, workspace FROM runs ORDER BY id').all();

  assert.doesNotThrow(() => migration.up(database));

  assert.deepEqual(runsColumns(database), colsAfterFirst);
  assert.deepEqual(
    database.prepare('SELECT id, repo_id, scope, workspace FROM runs ORDER BY id').all(),
    rowsAfterFirst,
  );
  assert.equal((database.prepare('SELECT COUNT(*) AS n FROM questions').get() as { n: number }).n, 1);
});

test('0043 leaves a runs table whose repo_id is already nullable untouched', () => {
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  // The post-migration shape: repo_id is already nullable and scope/workspace
  // already exist, so the rename dance must not run a second time.
  database.exec(`
    CREATE TABLE runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      project_id INTEGER NOT NULL,
      repo_id INTEGER,
      scope TEXT NOT NULL DEFAULT 'repo',
      workspace TEXT,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL
    );
  `);
  database.exec(
    `INSERT INTO runs (id, task_id, project_id, repo_id, scope, workspace, status, started_at) VALUES (1, 1, 1, NULL, 'project', '/tmp/ws', 'running', '2026-01-01T00:00:00.000Z')`,
  );

  const before = runsColumns(database);
  const migration = MIGRATIONS.find(m => m.id === '0043-runs-scope-workspace')!;
  migration.up(database);

  assert.deepEqual(runsColumns(database), before, 'a database already past the swap is left exactly as it is');
  assert.deepEqual(
    { ...(database.prepare('SELECT repo_id, scope, workspace FROM runs WHERE id = 1').get() as object) },
    { repo_id: null, scope: 'project', workspace: '/tmp/ws' },
  );
});

// ---------- 0044: umbrella status triggers ----------

function tasksTableFor0043(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_id INTEGER,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'backlog',
      updated_at TEXT
    );
  `);
}

function statusOf(database: DatabaseSync, id: number): string {
  return (database.prepare('SELECT status FROM tasks WHERE id = ?').get(id) as { status: string }).status;
}

function setStatus(database: DatabaseSync, id: number, status: string): void {
  database.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, id);
}

test('0044 derives a parent task status from its children through every rule, in precedence order', () => {
  const database = new DatabaseSync(':memory:');
  tasksTableFor0043(database);
  database.exec(`
    INSERT INTO tasks (id, parent_id, title, status) VALUES
      (1, NULL, 'Umbrella', 'backlog'),
      (2, 1, 'Child A', 'backlog'),
      (3, 1, 'Child B', 'backlog')
  `);

  const migration = MIGRATIONS.find(m => m.id === '0044-umbrella-status-triggers')!;
  migration.up(database);

  // Every child done -> done.
  setStatus(database, 2, 'done');
  setStatus(database, 3, 'done');
  assert.equal(statusOf(database, 1), 'done', 'every child done');

  // Any child running or waiting -> running, ahead of a done sibling.
  setStatus(database, 2, 'running');
  assert.equal(statusOf(database, 1), 'running', 'a running child beats a done sibling');
  setStatus(database, 2, 'waiting');
  assert.equal(statusOf(database, 1), 'running', 'waiting counts the same as running');

  // Every child in review or done -> review.
  setStatus(database, 2, 'review');
  assert.equal(statusOf(database, 1), 'review', 'review and done together');

  // Any child ready, review, or done (but not every child) -> ready.
  setStatus(database, 3, 'backlog');
  assert.equal(statusOf(database, 1), 'ready', 'a review child among a backlog sibling is ready, not review');
  setStatus(database, 2, 'done');
  assert.equal(statusOf(database, 1), 'ready', 'a done child among a backlog sibling is still only ready');
  setStatus(database, 2, 'ready');
  assert.equal(statusOf(database, 1), 'ready', 'a plain ready child among a backlog sibling');

  // Otherwise -> backlog.
  setStatus(database, 2, 'backlog');
  assert.equal(statusOf(database, 1), 'backlog', 'every child backlog');

  const updatedAt = (
    database.prepare('SELECT updated_at FROM tasks WHERE id = 1').get() as { updated_at: string | null }
  ).updated_at;
  assert.ok(updatedAt && updatedAt.length > 0, 'the parent"s updated_at moves too');
});

test('0044 recomputes the parent when a child is inserted or deleted, not only on a status change', () => {
  const database = new DatabaseSync(':memory:');
  tasksTableFor0043(database);
  database.exec(`
    INSERT INTO tasks (id, parent_id, title, status) VALUES
      (1, NULL, 'Umbrella', 'backlog'),
      (2, 1, 'Child A', 'backlog'),
      (3, 1, 'Child B', 'backlog')
  `);

  const migration = MIGRATIONS.find(m => m.id === '0044-umbrella-status-triggers')!;
  migration.up(database);

  database.exec(`INSERT INTO tasks (id, parent_id, title, status) VALUES (4, 1, 'Child C', 'done')`);
  assert.equal(statusOf(database, 1), 'ready', 'a freshly inserted done child among backlog siblings is ready');

  database.exec('DELETE FROM tasks WHERE id = 4');
  assert.equal(statusOf(database, 1), 'backlog', 'once the done child is gone, only backlog children are left');
});

test('0044 leaves a task with no children alone, including once its last child is deleted', () => {
  const database = new DatabaseSync(':memory:');
  tasksTableFor0043(database);
  database.exec(`INSERT INTO tasks (id, parent_id, title, status) VALUES (1, NULL, 'Ordinary task', 'ready')`);

  const migration = MIGRATIONS.find(m => m.id === '0044-umbrella-status-triggers')!;
  migration.up(database);

  // The trigger only fires from here on; giving this task its first child now
  // is what actually turns it into an umbrella and derives its status.
  database.exec(`INSERT INTO tasks (id, parent_id, title, status) VALUES (2, 1, 'Only child', 'done')`);
  assert.equal(statusOf(database, 1), 'done', 'its one child being done derives the umbrella as done');

  database.exec('DELETE FROM tasks WHERE id = 2');
  assert.equal(
    statusOf(database, 1),
    'done',
    'losing its last child leaves the task as whatever it last derived to, rather than reading zero children as vacuously done',
  );
});

test('0044 is a no-op on a tasks table too bare to have parent_id or updated_at', () => {
  const database = new DatabaseSync(':memory:');
  // The same ancient shape the addColumn test at the top of this file builds
  // to exercise other migrations in isolation: no parent_id, no updated_at.
  // 0044 must tolerate this rather than fail CREATE TRIGGER on a column the
  // table does not have - checked here against the migration directly, since
  // running the whole suite would also need every other migration's own
  // prerequisites (a repos table, in this case), which is not what this test
  // is about.
  database.exec(`
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'backlog'
    );
  `);
  database.exec(`INSERT INTO tasks (id, title) VALUES (1, 'pre-existing task')`);

  const migration = MIGRATIONS.find(m => m.id === '0044-umbrella-status-triggers')!;
  assert.doesNotThrow(() => migration.up(database));
  const triggers = database.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all();
  assert.deepEqual(triggers, [], 'no trigger can safely reference columns this bare table does not have');
});

test('0045 backfills a non-done task with no workflow onto the same workflow defaultWorkflowId would pick, leaves a done task and an already-set one alone, and is a no-op run twice', () => {
  const database = new DatabaseSync(':memory:');
  applySchema(database);
  runMigrations(database);

  const now = '2026-01-01T00:00:00.000Z';
  // Project 1: a Feature workflow and an alphabetically-earlier Bugfix, no
  // project default set - the task should land on Feature, not Bugfix.
  database.exec(`INSERT INTO projects (id, name, dir, created_at) VALUES (1, 'A', 'a', '${now}')`);
  database.exec(`
    INSERT INTO workflows (id, project_id, name, description, definition, created_at) VALUES
      (1, 1, 'Bugfix', '', '{}', '${now}'),
      (2, 1, 'Feature', '', '{}', '${now}')
  `);
  database.exec(
    `INSERT INTO tasks (id, project_id, title, status, created_at) VALUES (1, 1, 'Ready task', 'ready', '${now}')`,
  );
  database.exec(
    `INSERT INTO tasks (id, project_id, title, status, created_at) VALUES (2, 1, 'Done task', 'done', '${now}')`,
  );
  database.exec(
    `INSERT INTO tasks (id, project_id, title, status, workflow_id, created_at) VALUES (3, 1, 'Already set', 'ready', 1, '${now}')`,
  );

  // Project 2: a project default set to Bugfix, which must win over Feature.
  database.exec(`INSERT INTO projects (id, name, dir, created_at) VALUES (2, 'B', 'b', '${now}')`);
  database.exec(`
    INSERT INTO workflows (id, project_id, name, description, definition, created_at) VALUES
      (3, 2, 'Bugfix', '', '{}', '${now}'),
      (4, 2, 'Feature', '', '{}', '${now}')
  `);
  database.exec(`UPDATE projects SET default_workflow_id = 3 WHERE id = 2`);
  database.exec(
    `INSERT INTO tasks (id, project_id, title, status, created_at) VALUES (4, 2, 'Ready task', 'ready', '${now}')`,
  );

  // Project 3: no workflows at all - nothing to back-fill onto.
  database.exec(`INSERT INTO projects (id, name, dir, created_at) VALUES (3, 'C', 'c', '${now}')`);
  database.exec(
    `INSERT INTO tasks (id, project_id, title, status, created_at) VALUES (5, 3, 'Ready task', 'ready', '${now}')`,
  );

  const migration = MIGRATIONS.find(m => m.id === '0045-tasks-workflow-null-means-dynamic')!;
  const workflowOf = (id: number) =>
    (database.prepare('SELECT workflow_id FROM tasks WHERE id = ?').get(id) as { workflow_id: number | null })
      .workflow_id;

  migration.up(database);
  assert.equal(workflowOf(1), 2, 'backfilled to Feature, not the alphabetically-first Bugfix');
  assert.equal(workflowOf(2), null, 'a done task is left alone - it stays Dynamic if it ever reruns');
  assert.equal(workflowOf(3), 1, 'a task whose workflow was already set is left exactly as it was');
  assert.equal(workflowOf(4), 3, "the project's own default (Bugfix) wins over Feature");
  assert.equal(workflowOf(5), null, 'a project with no workflow to fall back onto stays null - genuinely Dynamic');

  migration.up(database);
  assert.equal(workflowOf(1), 2, 'running it again changes nothing');
  assert.equal(workflowOf(4), 3, 'running it again changes nothing');
  assert.equal(workflowOf(5), null, 'running it again changes nothing');
});

test('0061 backfills the tri-state Autopilot mode: an old on is on, an old off follows', () => {
  const database = new DatabaseSync(':memory:');
  // tasks and projects as they stood after 0052 and 0060: autopilot is the
  // legacy NOT NULL 0/1 column, and nothing could yet say "explicitly off".
  database.exec(`
    CREATE TABLE projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      autopilot INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO projects (name) VALUES ('p');
    INSERT INTO tasks (title, autopilot) VALUES ('was on', 1), ('was off', 0);
  `);
  const migration = MIGRATIONS.find(m => m.id === '0061-autopilot-scope')!;
  migration.up(database);
  migration.up(database); // idempotent: a second pass changes nothing

  const modes = database.prepare('SELECT title, autopilot_mode FROM tasks ORDER BY id').all();
  assert.deepEqual(
    modes.map(r => ({ ...r })),
    [
      { title: 'was on', autopilot_mode: 'on' },
      { title: 'was off', autopilot_mode: null },
    ],
  );
  const project = database
    .prepare('SELECT autopilot, autopilot_paused_reason, autopilot_when_stuck FROM projects')
    .get();
  assert.deepEqual({ ...project }, { autopilot: 0, autopilot_paused_reason: null, autopilot_when_stuck: 'park' });
});

test('0062-projects-auto-merge adds an off-by-default switch and is idempotent', () => {
  const database = new DatabaseSync(':memory:');
  database.exec(`CREATE TABLE projects (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO projects (name) VALUES ('p');`);
  const migration = MIGRATIONS.find(m => m.id === '0062-projects-auto-merge')!;
  migration.up(database);
  migration.up(database);
  const row = database.prepare('SELECT auto_merge FROM projects').get();
  assert.deepEqual({ ...row }, { auto_merge: 0 });
});
