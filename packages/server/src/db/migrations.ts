import type { DatabaseSync } from 'node:sqlite';
import { db } from './connection.js';
import { nowIso } from '../util.js';
import { MEDIA_JOBS_TABLE } from './schema.js';

// Ordered schema migrations. `CREATE TABLE IF NOT EXISTS` in ./schema.ts does
// not add a column to a table that already exists from an older release, so
// every column added after a table shipped lives here instead, in the order it
// was introduced.
//
// Each entry is applied at most once per database: schema_migrations records the
// id after `up` returns. Every `up` is still written to be idempotent ("add the
// column only if it is missing"), because a database that predates this table
// already has most of these columns and will run the whole list once, harmlessly,
// on its first boot against this code.
//
// Never renumber, reorder or reword an id that has shipped: the id is the only
// record a database keeps of what it has already had done to it.

export interface Migration {
  id: string;
  /** What this migration is for, in the words of the change that introduced it. */
  description: string;
  up: (database: DatabaseSync) => void;
}

/**
 * Add a column unless the table already has it. A table that does not exist at
 * all is skipped rather than failed on: ./schema.ts carries its full definition,
 * so it will be created complete and needs no migration.
 */
function ensureColumn(database: DatabaseSync, table: string, column: string, decl: string): void {
  const cols = database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (cols.length === 0) return;
  if (!cols.some(c => c.name === column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

/** One `ensureColumn` per migration, which is what most of them are. */
function addColumn(id: string, description: string, table: string, column: string, decl: string): Migration {
  return { id, description, up: database => ensureColumn(database, table, column, decl) };
}

// docs/product-tasks-plan.md, Phase 5a: the SQL that recomputes an umbrella
// task's status from its children, shared by all three triggers below (an
// insert, a delete, and a status change each recompute the same way). SQLite
// triggers cannot call into a shared subroutine, so this is a JS template
// rather than a fourth trigger the other three would have to call - repeating
// the CASE by hand across three CREATE TRIGGER statements would drift the
// moment one of them was edited without the other two.
//
// The precedence, checked in order: every child done makes the umbrella done;
// any child running or waiting (Friday is actively working on at least one of
// them) makes it running; every child sitting in review or done makes it
// review; any child ready, in review, or done makes it ready; otherwise it is
// backlog. There is no "any child failed" rule: a task's own status vocabulary
// (backlog, ready, running, waiting, review, done) never includes 'failed' -
// that belongs to a run, not a task - so the umbrella model has nothing to key
// off there. The outer WHERE only fires while the parent still has at least
// one child left, so deleting the last one leaves whatever status the umbrella
// already had rather than reading a "no children" aggregate as vacuously done.
function umbrellaStatusRecompute(parentIdExpr: string): string {
  return `
    UPDATE tasks SET
      status = CASE
        WHEN NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = ${parentIdExpr} AND c.status != 'done') THEN 'done'
        WHEN EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = ${parentIdExpr} AND c.status IN ('running', 'waiting')) THEN 'running'
        WHEN NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = ${parentIdExpr} AND c.status NOT IN ('review', 'done')) THEN 'review'
        WHEN EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = ${parentIdExpr} AND c.status IN ('ready', 'review', 'done')) THEN 'ready'
        ELSE 'backlog'
      END,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = ${parentIdExpr}
      AND EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = ${parentIdExpr});
  `;
}

export const MIGRATIONS: Migration[] = [
  addColumn(
    '0001-tasks-workflow-id',
    'The workflow a task runs, chosen per task instead of per project.',
    'tasks',
    'workflow_id',
    'INTEGER REFERENCES workflows(id) ON DELETE SET NULL',
  ),
  addColumn('0002-runs-diff-stat', "A run's summary of what it changed.", 'runs', 'diff_stat', 'TEXT'),
  addColumn('0003-tasks-due-date', 'An optional due date on a task.', 'tasks', 'due_date', 'TEXT'),
  addColumn(
    '0004-projects-auto-run',
    'Whether the scheduler may start runs for this project on its own.',
    'projects',
    'auto_run',
    'INTEGER NOT NULL DEFAULT 0',
  ),
  addColumn(
    '0005-projects-max-concurrent',
    'How many runs this project may have in flight at once.',
    'projects',
    'max_concurrent',
    'INTEGER NOT NULL DEFAULT 2',
  ),
  addColumn(
    '0006-projects-max-run-cost',
    'The spend ceiling for a single run; 0 means no ceiling.',
    'projects',
    'max_run_cost',
    'REAL NOT NULL DEFAULT 0',
  ),
  addColumn(
    '0007-projects-prefix',
    'Optional short code (e.g. "FRI") prefixed onto per-project task numbers for display.',
    'projects',
    'prefix',
    'TEXT',
  ),
  addColumn(
    '0008-task-drafts-attachment-bucket',
    // Task #88 / Task #92: the bucket token the draft's pre-upload attachments are held
    // against, so a failed draft can still be retried against the same files instead of
    // orphaning them the moment the row is reopened, and the review form the draft comes
    // back through can recover them instead of filing the ticket against an empty one.
    "The bucket a draft's files were staged from, so a retry or the review form finds them again.",
    'task_drafts',
    'attachment_bucket',
    'TEXT',
  ),
  addColumn(
    '0009-runs-budget-waived',
    "Whether a human waived this run's project spend ceiling.",
    'runs',
    'budget_waived',
    'INTEGER NOT NULL DEFAULT 0',
  ),
  addColumn(
    '0010-tasks-hold-run',
    // Task #49: a Done task dragged back to Up Next/Plan lands in the same 'ready'
    // status the scheduler pulls its queue from. Without this, the periodic sweep
    // (or the next free run slot) picks it up and silently starts a new run within
    // seconds, even though the synchronous kick on that one request was skipped.
    // Set whenever a done task leaves 'done'; cleared by an explicit reopen or start.
    'Keeps the scheduler off a task that was just dragged out of Done.',
    'tasks',
    'hold_run',
    'INTEGER NOT NULL DEFAULT 0',
  ),
  addColumn(
    '0011-runs-lessons-used',
    // Ids of the failure lessons injected into this run's prompts, as JSON, so the
    // learning loop can tell which lessons preceded a success or a recurrence.
    "Ids of the failure lessons injected into this run's prompts, as JSON.",
    'runs',
    'lessons_used',
    'TEXT',
  ),
  addColumn(
    '0012-runs-input',
    // The exact text sent to the agent to start the run (the task's spec, or the
    // follow-up instructions), frozen at run creation - so a later reader can see
    // what this run was actually asked to do even if the spec changes after.
    'The exact text sent to the agent to start the run, frozen at run creation.',
    'runs',
    'input',
    'TEXT',
  ),
  addColumn(
    '0013-plan-messages-questions',
    'The suggested answers a plan reply offers, as JSON; null on a reply that asks nothing.',
    'plan_messages',
    'questions',
    'TEXT',
  ),
  addColumn(
    '0014-plan-messages-ready',
    'Whether the reply declared the plan ready to break down into tasks.',
    'plan_messages',
    'ready',
    'INTEGER NOT NULL DEFAULT 0',
  ),
  addColumn(
    '0015-plan-messages-injected',
    // Task #69: sent while its turn was still running and folded into that live turn
    // instead of starting one of its own.
    'Whether the message was folded into a live turn instead of starting one of its own.',
    'plan_messages',
    'injected',
    'INTEGER NOT NULL DEFAULT 0',
  ),
  {
    id: '0016-plan-sessions-model-effort',
    // Task #28: challenge_level bundled a model and a reasoning effort into one closed
    // ladder (light/standard/deep/max). model and effort are now independent dials, so a
    // pre-existing session needs both columns added and backfilled from the ladder rung
    // it was on - only in the same pass that adds the columns, so re-running this is a
    // no-op and a session that was 'deep' keeps running on Opus/high after the upgrade.
    description: "Splits a plan session's challenge_level ladder into independent model and effort dials.",
    up: database => {
      const cols = database.prepare('PRAGMA table_info(plan_sessions)').all() as { name: string }[];
      if (!cols.length || cols.some(c => c.name === 'model')) return;
      database.exec(`ALTER TABLE plan_sessions ADD COLUMN model TEXT NOT NULL DEFAULT 'sonnet'`);
      database.exec(`ALTER TABLE plan_sessions ADD COLUMN effort TEXT NOT NULL DEFAULT 'medium'`);
      if (cols.some(c => c.name === 'challenge_level')) {
        database.exec(`
        UPDATE plan_sessions SET
          model = CASE challenge_level WHEN 'light' THEN 'haiku' WHEN 'deep' THEN 'opus' WHEN 'max' THEN 'fable' ELSE 'sonnet' END,
          effort = CASE challenge_level WHEN 'light' THEN 'low' WHEN 'deep' THEN 'high' WHEN 'max' THEN 'max' ELSE 'medium' END
      `);
      }
    },
  },
  {
    id: '0017-plan-sessions-process-tracking',
    // Task #37: a plan turn's detached process was never tracked, so a boot-time
    // sweep could not tell a live turn (survives a restart by design, see claude.ts)
    // from a genuinely crashed one and rejected both. Mirrors the pid/out_file/
    // out_offset bookkeeping runs already keep per stage.
    description: "Tracks a plan turn's detached process so a boot-time sweep can tell live from crashed.",
    up: database => {
      ensureColumn(database, 'plan_sessions', 'pid', 'INTEGER');
      ensureColumn(database, 'plan_sessions', 'out_file', 'TEXT');
      ensureColumn(database, 'plan_sessions', 'out_offset', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(database, 'plan_sessions', 'attempt_started_at', 'TEXT');
    },
  },
  {
    id: '0018-task-repos-join-table',
    // Task #6: replace tasks.repo_id (single FK) with task_repos join table.
    // Backfill task_repos from the old column, then drop it. Only runs once: after the
    // column is gone the check is a no-op. SQLite 3.35+ supports ALTER TABLE DROP COLUMN.
    description: 'Replaces tasks.repo_id (single FK) with the task_repos join table, backfilling it first.',
    up: database => {
      database.exec(`CREATE TABLE IF NOT EXISTS task_repos (
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
    PRIMARY KEY (task_id, repo_id)
  )`);
      database.exec(`CREATE INDEX IF NOT EXISTS idx_task_repos_task ON task_repos(task_id)`);
      const taskCols = database.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
      if (taskCols.some(c => c.name === 'repo_id')) {
        database.exec(
          `INSERT OR IGNORE INTO task_repos (task_id, repo_id) SELECT id, repo_id FROM tasks WHERE repo_id IS NOT NULL`,
        );
        database.exec(`ALTER TABLE tasks DROP COLUMN repo_id`);
      }
    },
  },
  addColumn(
    '0019-projects-root-path',
    "Where the project's files live. Null keeps the pre-existing default slot under PROJECTS_DIR.",
    'projects',
    'root_path',
    'TEXT',
  ),
  {
    id: '0020-repos-github-source',
    // Repos included from a connected GitHub account carry their owner/name and clone URL;
    // a reference repo lives outside the project folder and is never cloned into it.
    description: 'Where a repo came from: a connected GitHub account, or a plain local path.',
    up: database => {
      ensureColumn(database, 'repos', 'full_name', 'TEXT');
      ensureColumn(database, 'repos', 'clone_url', 'TEXT');
      ensureColumn(database, 'repos', 'source', `TEXT NOT NULL DEFAULT 'local'`);
      ensureColumn(database, 'repos', 'is_reference', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(database, 'repos', 'last_synced_at', 'TEXT');
    },
  },
  addColumn(
    '0021-projects-github-account',
    // The GitHub account this project's branches, pushes and pull requests go out
    // as - one of the accounts the GitHub CLI already holds on this machine. Only
    // the login is stored; the token is fetched from the CLI when a command needs
    // it, so revoking it there revokes it here. Null keeps the old behaviour of
    // using whichever account gh has active.
    "The GitHub account this project's branches, pushes and pull requests go out as.",
    'projects',
    'github_account',
    'TEXT',
  ),
  addColumn(
    '0022-projects-default-repo-id',
    // The repo a new task targets when nobody picks one. Chosen at project creation
    // from the repos found in the project folder.
    'The repo a new task targets when nobody picks one.',
    'projects',
    'default_repo_id',
    'INTEGER REFERENCES repos(id) ON DELETE SET NULL',
  ),
  addColumn(
    '0023-chat-sessions-effort',
    'How hard a chat session thinks per reply, the same ladder whiteboards use.',
    'chat_sessions',
    'effort',
    `TEXT NOT NULL DEFAULT 'medium'`,
  ),
  addColumn(
    '0024-projects-auto-approve-plans',
    // When on, a workflow's "plan" stage gate skips the manual approval step: the
    // recommended answer to each inline plan question is accepted automatically and
    // the run proceeds straight to implementation.
    'Skips the manual approval step on a workflow\'s "plan" stage gate.',
    'projects',
    'auto_approve_plans',
    'INTEGER NOT NULL DEFAULT 0',
  ),
  addColumn(
    '0025-chat-messages-injected',
    // Task #68: whether this user message was injected into an already-running turn
    // instead of starting its own - the UI badges it so two user bubbles in a row
    // read as what they are.
    'Whether this user message was injected into an already-running turn instead of starting its own.',
    'chat_messages',
    'injected',
    'INTEGER NOT NULL DEFAULT 0',
  ),
  {
    id: '0026-task-deps-table',
    // Task #79: task_deps orders tickets that came out of the same whiteboard
    // breakdown, so the scheduler never runs two overlapping ones at once. Created
    // here too (not just in ./schema.ts) so a database migrated in place - rather
    // than created fresh - still gets the table, mirroring the task_repos pattern.
    description: 'Orders tickets from one whiteboard breakdown so the scheduler never runs two overlapping ones.',
    up: database => {
      database.exec(`CREATE TABLE IF NOT EXISTS task_deps (
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    depends_on_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    reason TEXT NOT NULL DEFAULT 'plan',
    PRIMARY KEY (task_id, depends_on_id)
  )`);
      database.exec(`CREATE INDEX IF NOT EXISTS idx_task_deps_task ON task_deps(task_id)`);
      database.exec(`CREATE INDEX IF NOT EXISTS idx_task_deps_depends_on ON task_deps(depends_on_id)`);
    },
  },
  addColumn(
    '0027-tasks-plan-session-id',
    // Which whiteboard a ticket came from, so tickets from one breakdown batch are
    // identifiable at all - today they are indistinguishable from a hand-typed task.
    // Null on every pre-existing task and on anything created outside Plan Mode.
    'Which whiteboard a ticket came from; null outside Plan Mode.',
    'tasks',
    'plan_session_id',
    'INTEGER REFERENCES plan_sessions(id) ON DELETE SET NULL',
  ),
  addColumn(
    '0028-questions-full-text',
    "The question's untruncated body, when the summary shown in the list is shorter.",
    'questions',
    'full_text',
    'TEXT',
  ),
  {
    id: '0029-attachments-evidence-links',
    // Evidence is tied to the run, stage and check round that produced it, and to
    // its set when it came from a recorded flow, so a rerun's evidence can sit
    // beside the previous run's rather than mixing with it. Older rows keep nulls.
    description: 'Ties an attachment to the run, stage, check round and evidence set that produced it.',
    up: database => {
      ensureColumn(database, 'attachments', 'run_id', 'INTEGER');
      ensureColumn(database, 'attachments', 'stage_id', 'TEXT');
      ensureColumn(database, 'attachments', 'round', 'INTEGER');
      ensureColumn(database, 'attachments', 'set_id', 'INTEGER');
    },
  },
  addColumn(
    '0030-projects-verification',
    // How to start this project's product for a verification stage, as JSON
    // (services/verification.ts). Null means no stage can drive the product.
    "How to start this project's product for a verification stage, as JSON.",
    'projects',
    'verification',
    'TEXT',
  ),
  addColumn(
    '0031-followups-reverify',
    // A follow-up asked for from the box at the bottom of the task re-records the
    // flows once it has applied, so the reviewer sees the revised build the same
    // way they saw the first.
    'Whether this follow-up re-records the flows once it has applied.',
    'followups',
    'reverify',
    'INTEGER NOT NULL DEFAULT 0',
  ),
  addColumn(
    '0032-projects-mcp',
    "Which MCP servers a project's agents may use, and through which they may write.",
    'projects',
    'mcp',
    'TEXT',
  ),
  {
    id: '0033-evidence-sets-drift',
    // Visual regression: one recording per flow pinned as the baseline, and on
    // every later recording how far it drifted from it.
    description: 'One recording per flow pinned as the baseline, and how far each later one drifted from it.',
    up: database => {
      ensureColumn(database, 'evidence_sets', 'baseline', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(database, 'evidence_sets', 'drift', 'TEXT');
    },
  },
  addColumn(
    '0034-questions-plan-questions',
    // The plan stage's inline questions (FRIDAY_PLAN_QUESTIONS), as JSON PlanQuestion[]
    // with a "selected" index folded in once answered; null when the plan asked nothing.
    "The plan stage's inline questions as JSON; null when the plan asked nothing.",
    'questions',
    'plan_questions',
    'TEXT',
  ),
  {
    id: '0035-lessons-usage-counts',
    // docs/memory-plan.md, Phase 5: how often a lesson was actually injected into a
    // stage prompt versus how often a stage result named it as one it followed, so
    // scoring can tell a rule agents use from one they only ever scroll past.
    description: 'How often a lesson was injected into a prompt, and how often a stage result said it was applied.',
    up: database => {
      ensureColumn(database, 'lessons', 'times_injected', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(database, 'lessons', 'times_applied', 'INTEGER NOT NULL DEFAULT 0');
    },
  },
  addColumn(
    '0036-runs-context-chars',
    // docs/memory-plan.md, Phase 6: the characters of static context (task, memory,
    // synced digests, lessons, prior stages) every prompt of this run carried, so
    // the cost of what a run reads is a number instead of a guess.
    "The characters of static context this run's prompts carried, summed across every stage.",
    'runs',
    'context_chars',
    'INTEGER NOT NULL DEFAULT 0',
  ),
  addColumn(
    '0037-comments-author-name',
    // Portability 1c: an imported comment keeps its author's name even though
    // there is no local user row for them. Null for every comment written on
    // this instance, where user_id (and the users join) already carries the name.
    "An imported comment's author name, filled only when it has no user row here.",
    'comments',
    'author_name',
    'TEXT',
  ),
  addColumn(
    '0038-tasks-origin',
    // Portability 2a: `<instance uuid>:<source task id>` for a task that arrived
    // through import, so a second import of the same export is recognised and
    // can be skipped rather than duplicated. Null for every task created here.
    'Where an imported task came from, so a second import of it can be recognised.',
    'tasks',
    'origin',
    'TEXT',
  ),
  {
    id: '0039-projects-default-workflow',
    // Every project that already has a workflow named Feature gets it recorded as
    // the default, once, so the fallback services/tasks.ts's defaultWorkflowId
    // uses has something to read instead of guessing alphabetically. A project
    // without one, or with the column already set (by this backfill or a human),
    // is left exactly as it is.
    description: "Backfills each project's default workflow to its Feature workflow, where it has one.",
    up: database => {
      ensureColumn(database, 'projects', 'default_workflow_id', 'INTEGER');
      // Same "a table that does not exist yet needs nothing done to it" rule as
      // ensureColumn: some of the partial, pre-schema databases the other
      // migrations in this file are exercised against have neither table.
      const projectsCols = database.prepare('PRAGMA table_info(projects)').all() as { name: string }[];
      const workflowsCols = database.prepare('PRAGMA table_info(workflows)').all() as { name: string }[];
      if (!projectsCols.length || !workflowsCols.length) return;
      database.exec(`
        UPDATE projects SET default_workflow_id = (
          SELECT MIN(w.id) FROM workflows w WHERE w.project_id = projects.id AND w.name = 'Feature'
        )
        WHERE default_workflow_id IS NULL
      `);
    },
  },
  {
    id: '0040-lessons-category',
    // docs/memory-categories-plan.md, Phase 1: every lesson gets a closed-vocabulary
    // category so a stage can eventually ask for the categories it wants instead of
    // ranking every lesson the same way. Null means "not classified yet" - every
    // writer (upsertLesson, the reflection and post-mortem prompts, the human create
    // route, portability's import) sets one going forward, and services/learning's
    // backfillCategories classifies whatever this migration leaves null, once at boot.
    description: 'A closed-vocabulary category per lesson, nullable until the boot backfill classifies it.',
    up: database => {
      ensureColumn(database, 'lessons', 'category', 'TEXT');
      const cols = database.prepare('PRAGMA table_info(lessons)').all() as { name: string }[];
      if (!cols.length) return;
      database.exec('CREATE INDEX IF NOT EXISTS idx_lessons_category ON lessons(project_id, category)');
    },
  },
  {
    id: '0041-repos-role-consumes',
    // docs/product-tasks-plan.md, Phase 1a and 1b: what part of the product a
    // repository is (backend, web, mobile, library, infra, other) and which of
    // the project's other repositories it consumes, so a run can be told the
    // roles of its siblings and a fan-out can start them in dependency order.
    // role_source says whether a person saved the role ('set') or Friday's
    // sync only proposed it ('proposed'); a null role with 'proposed' means no
    // proposal has been made yet.
    description:
      "A repository's role in the product, the repositories it consumes, and whether a person confirmed the role.",
    up: database => {
      ensureColumn(database, 'repos', 'role', 'TEXT');
      ensureColumn(database, 'repos', 'consumes', "TEXT NOT NULL DEFAULT '[]'");
      ensureColumn(database, 'repos', 'role_source', "TEXT NOT NULL DEFAULT 'proposed'");
    },
  },
  {
    id: '0042-repo-context-manifest',
    // docs/product-tasks-plan.md, Phase 1c: the interface manifest of a
    // repository (its routes, the API calls it makes, or its exported surface,
    // by role), written by a built-in agent on Sync repos and redone only when
    // the hash over the files it was read from changes - the same shape as the
    // conventions digest and its conventions_hash.
    description: "A repository's interface manifest and the hash of the files it was read from.",
    up: database => {
      ensureColumn(database, 'repo_context', 'manifest', 'TEXT');
      ensureColumn(database, 'repo_context', 'manifest_hash', "TEXT NOT NULL DEFAULT ''");
    },
  },
  {
    id: '0043-runs-scope-workspace',
    // docs/product-tasks-plan.md, Phase 2a: a run is either one repository's
    // run (scope 'repo', the only kind until now) or a project-scope stage's
    // run, which works in a task workspace holding every repository and has no
    // repository of its own. repo_id therefore has to allow null. SQLite cannot
    // drop a NOT NULL in place, and dropping the whole table to rebuild it
    // would fire the ON DELETE CASCADE of every child table that references
    // runs(id), so the column is swapped instead: renamed aside, re-added
    // without the constraint, copied, and the old one dropped. Nothing indexes
    // or references runs.repo_id, which is what makes DROP COLUMN legal here.
    // The swap runs only while repo_id is still NOT NULL, so a database that
    // has been through it once is left alone.
    description:
      "A run's scope (repo or project), the workspace a project-scope run works in, and a repo_id that may be null for one.",
    up: database => {
      const cols = database.prepare('PRAGMA table_info(runs)').all() as { name: string; notnull: number }[];
      if (!cols.length) return;
      ensureColumn(database, 'runs', 'scope', "TEXT NOT NULL DEFAULT 'repo'");
      ensureColumn(database, 'runs', 'workspace', 'TEXT');
      const repoId = cols.find(c => c.name === 'repo_id');
      if (repoId?.notnull) {
        database.exec('ALTER TABLE runs RENAME COLUMN repo_id TO repo_id_required');
        database.exec('ALTER TABLE runs ADD COLUMN repo_id INTEGER');
        database.exec('UPDATE runs SET repo_id = repo_id_required');
        database.exec('ALTER TABLE runs DROP COLUMN repo_id_required');
      }
    },
  },
  {
    id: '0044-umbrella-status-triggers',
    // docs/product-tasks-plan.md, Phase 5a: a task with children is an
    // umbrella - it is never run itself, and its status is always derived from
    // its children rather than set directly. Three triggers keep that
    // derivation live: a child's status changing, a child being inserted (a
    // fresh subtask, or the whiteboard batch route's fan-out under a new
    // parent), and a child being deleted all recompute the parent. An
    // umbrella's own status changing never recurses back into these triggers,
    // because nesting is refused at creation (services/tasks.ts's createTask),
    // so the parent this recompute writes to never itself has a parent_id.
    description: "Derives a parent task's status from its children on every child insert, delete, and status change.",
    up: database => {
      const cols = database.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
      if (!cols.length) return; // no tasks table yet; schema.ts creates one with everything these triggers need
      const names = new Set(cols.map(c => c.name));
      // parent_id, status and updated_at have all been part of tasks since
      // before any migration in this file existed; a table too bare to have
      // them (some of this file's own tests build one, to exercise an
      // addColumn migration in isolation) has nothing yet worth deriving.
      if (!names.has('parent_id') || !names.has('status') || !names.has('updated_at')) return;
      database.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_tasks_umbrella_status_update
        AFTER UPDATE OF status ON tasks
        WHEN NEW.parent_id IS NOT NULL
        BEGIN
          ${umbrellaStatusRecompute('NEW.parent_id')}
        END;
      `);
      database.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_tasks_umbrella_status_insert
        AFTER INSERT ON tasks
        WHEN NEW.parent_id IS NOT NULL
        BEGIN
          ${umbrellaStatusRecompute('NEW.parent_id')}
        END;
      `);
      database.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_tasks_umbrella_status_delete
        AFTER DELETE ON tasks
        WHEN OLD.parent_id IS NOT NULL
        BEGIN
          ${umbrellaStatusRecompute('OLD.parent_id')}
        END;
      `);
    },
  },
  {
    id: '0045-tasks-workflow-null-means-dynamic',
    // A task's workflow_id used to mean "run the project's default workflow"
    // when null; it now means Dynamic instead - no predefined stage sequence
    // (services/dynamicWorkflow.ts) - a deliberate choice, not a placeholder.
    // Back-fill every non-done task that predates this meaning onto the
    // workflow it would actually have started on (services/tasks.ts's
    // defaultWorkflowId: the project's own default, else its Feature
    // workflow, else the alphabetically-first one), so only a workflow_id set
    // to null from now on means Dynamic. A done task is left alone: it never
    // runs again as itself, and a person who explicitly reruns it can pick a
    // workflow at that point. A project with no workflow to fall back onto
    // leaves the column null, which is the right outcome either way - the
    // task simply becomes Dynamic, rather than staying stuck with nothing to
    // run on.
    description:
      "Backfills every non-done task's null workflow_id onto the workflow it would have started on, before null meant Dynamic.",
    up: database => {
      const taskCols = database.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
      const projectCols = database.prepare('PRAGMA table_info(projects)').all() as { name: string }[];
      const workflowCols = database.prepare('PRAGMA table_info(workflows)').all() as { name: string }[];
      if (!taskCols.length || !projectCols.length || !workflowCols.length) return;
      database.exec(`
        UPDATE tasks SET workflow_id = (
          SELECT COALESCE(
            (SELECT w.id FROM workflows w
               JOIN projects p ON p.default_workflow_id = w.id
               WHERE p.id = tasks.project_id AND w.project_id = tasks.project_id),
            (SELECT w.id FROM workflows w WHERE w.project_id = tasks.project_id AND w.name = 'Feature' ORDER BY w.id LIMIT 1),
            (SELECT w.id FROM workflows w WHERE w.project_id = tasks.project_id ORDER BY w.name LIMIT 1)
          )
        )
        WHERE workflow_id IS NULL AND status != 'done'
      `);
    },
  },
  addColumn(
    '0046-tasks-effort-level',
    // docs/workflow-simplification-plan.md, Phase 3: how much thinking this task
    // is worth - light, standard or deep - which shifts every stage's rung on
    // the project's model ladder up or down as the stage starts. Every existing
    // task reads as standard, which resolves each rung exactly as the project
    // wrote it, so the column changes nothing until something sets it.
    "How much thinking a task is worth (light, standard, deep), which shifts each stage's rung.",
    'tasks',
    'effort_level',
    "TEXT NOT NULL DEFAULT 'standard'",
  ),
  addColumn(
    '0047-docs-kind',
    // docs/workflow-simplification-plan.md, Phase 4: what a document is for.
    // 'reference' is every document that exists today - read on demand through
    // @doc:<slug> - and 'plan' is one the Docs tab can break down into an
    // umbrella and its tickets. Nothing else about a document changes with it.
    "What a document is for: 'reference' (read on demand) or 'plan' (breakable into tasks).",
    'docs',
    'kind',
    "TEXT NOT NULL DEFAULT 'reference'",
  ),
  addColumn(
    '0048-docs-umbrella-task-id',
    // The umbrella a plan document was broken down into, so a second breakdown
    // lands its new tickets under the same parent instead of starting a rival
    // one. ON DELETE SET NULL, the same rule tasks.parent_id already uses:
    // deleting the umbrella leaves the document, unconverted, rather than
    // taking it with it.
    'The umbrella task a plan document was broken down into; null until it is converted.',
    'docs',
    'umbrella_task_id',
    'INTEGER REFERENCES tasks(id) ON DELETE SET NULL',
  ),
  addColumn(
    '0049-plan-sessions-doc-id',
    // Which plan document a session was started from, so "a breakdown is
    // running for this document" is a query rather than a guess at its name,
    // and so re-breaking a converted plan can find the session it made.
    'The plan document a session was created from, for sessions the Docs tab started.',
    'plan_sessions',
    'doc_id',
    'INTEGER REFERENCES docs(id) ON DELETE SET NULL',
  ),
  {
    id: '0050-attachments-sent',
    // Task #114: the attach row is for what is queued to go out next, so a file
    // has to know whether it has already been said. sent_at is that line -
    // null means still staged in the box - and message_id names the run message
    // it rode along with, when it was one, so the thread can show it in that
    // bubble instead of leaving it on the original ask forever. ON DELETE SET
    // NULL: deleting a run must not take the file with it, and with foreign
    // keys on, RESTRICT would block the delete outright.
    //
    // Every input file a task already has went out with something long before
    // this column existed, so the backfill dates them to their upload rather
    // than leaving them staged - which would show every one of them in the
    // composer of every existing task, the bug this is fixing.
    description: 'When an input attachment went out with a message, and the run message that carried it.',
    up: database => {
      ensureColumn(database, 'attachments', 'sent_at', 'TEXT');
      ensureColumn(database, 'attachments', 'message_id', 'INTEGER REFERENCES run_messages(id) ON DELETE SET NULL');
      const cols = database.prepare('PRAGMA table_info(attachments)').all() as { name: string }[];
      if (!cols.length) return;
      database.exec(
        `UPDATE attachments SET sent_at = created_at WHERE kind = 'input' AND owner_kind = 'task' AND sent_at IS NULL`,
      );
    },
  },
  addColumn(
    '0051-runs-resume-status',
    // The status a run has to put its task back into when it ends, instead of
    // the 'review' a success normally means or the 'ready' a failure does. Null
    // on every ordinary run; set by the ones started against work that was
    // already finished - services/generateEvidence.ts records a flow for a
    // 'done' task, which must still read as done afterwards.
    'The task status a run restores when it ends, for a run started on already-finished work.',
    'runs',
    'resume_status',
    'TEXT',
  ),
  addColumn(
    '0052-tasks-autopilot',
    // Task #122: a per-task switch, not a project one. When on, every human
    // checkpoint of this task's runs - a human gate, an agent's mid-run
    // question, an exhausted check loop - is decided by the counter agent in
    // the person's place (services/runner/autopilot.ts). Every existing task
    // reads as off, so the column changes nothing until something sets it.
    'Whether the counter agent decides every human checkpoint of this task in a person’s place.',
    'tasks',
    'autopilot',
    'INTEGER NOT NULL DEFAULT 0',
  ),
  {
    id: '0053-decisions-table',
    // Task #122: every decision the counter agent makes for a person - which
    // question it answered, what it decided, and why - as its own row rather
    // than a comment, so the task's timeline can show it and a restart can find
    // a call that was still in flight. Created here too (not just in
    // ./schema.ts) so a database migrated in place still gets the table,
    // mirroring the task_deps pattern above.
    description: 'Records every checkpoint the counter agent decided in a person’s place on an Autopilot task.',
    up: database => {
      database.exec(`CREATE TABLE IF NOT EXISTS decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    run_id INTEGER REFERENCES runs(id) ON DELETE CASCADE,
    question_id INTEGER REFERENCES questions(id) ON DELETE SET NULL,
    stage_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    verdict TEXT NOT NULL DEFAULT 'pending',
    answer TEXT,
    reasoning TEXT NOT NULL DEFAULT '',
    cost_usd REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    decided_at TEXT
  )`);
      database.exec(`CREATE INDEX IF NOT EXISTS idx_decisions_task ON decisions(task_id)`);
    },
  },
  addColumn(
    '0054-interventions-stage',
    // docs/task-chat-plan.md: words typed into a stage that has not started are
    // held for that stage, not for the next boundary. A row naming a stage is
    // drained only when that stage starts; a row without one keeps the old
    // next-boundary behaviour, so every existing intervention reads as before.
    'Which stage a held message is for, so it is delivered when that stage starts rather than at the next boundary.',
    'run_interventions',
    'stage_id',
    'TEXT',
  ),
  addColumn(
    '0055-docs-part',
    // docs/video-plan.md, Sub-project 1: which part of a project's brand kit a
    // brand document is (notes, logo, wordmark, font, ...). Null on reference and
    // plan documents, so every existing row reads exactly as before.
    'Which part of the brand kit a brand document is; null for reference and plan documents.',
    'docs',
    'part',
    'TEXT',
  ),
  {
    id: '0056-media-jobs',
    // docs/video-plan.md, Sub-project 4: every media generation a video run
    // asked for - which provider and model, what it was estimated at and what
    // it cost, the vendor's job id while it is still being made, and the
    // attachment it became. The budget, the cache and the boot resume all read
    // it. Created here too so a database migrated in place gets the table.
    description: 'Records every media generation a video run asked for, its cost and the file it became.',
    up: database => database.exec(MEDIA_JOBS_TABLE),
  },
  addColumn(
    '0057-projects-video',
    // docs/video-plan.md, Sub-project 4: the project's media choices as JSON
    // ({ footage, stills, voice, music, budget_usd }). Null reads as no provider
    // chosen and the default budget, so every existing project is unchanged.
    'A project’s media provider per capability and its media budget per run, as JSON.',
    'projects',
    'video',
    'TEXT',
  ),
  addColumn(
    '0058-runs-token',
    // docs/video-plan.md, Sub-project 4: the secret a video stage's friday-media
    // shim authenticates with, issued when the run starts and nulled when it
    // ends. On the row, so a stage reattached after a restart keeps working.
    'The per-run secret a stage’s friday-media calls authenticate with, null once the run has ended.',
    'runs',
    'token',
    'TEXT',
  ),
  addColumn(
    '0060-projects-merge-method',
    // docs/autopilot-plan.md, Chunk A2: how a pull request lands (Merge All now,
    // auto-merge later). The default is 'squash', decided by the owner on
    // 2026-09-30 - a CHANGE from the merge commits Friday used until now, so every
    // existing project migrates to squash too. The ids 0055-0059 are reserved by
    // the plan for work on other branches; ids only need to be unique and never
    // reused, not consecutive.
    'How this project lands a pull request: squash, merge (a merge commit) or rebase.',
    'projects',
    'merge_method',
    "TEXT NOT NULL DEFAULT 'squash'",
  ),
  {
    id: '0061-autopilot-scope',
    // docs/autopilot-plan.md, Chunk B: Autopilot gains a project switch and a
    // per-feature (umbrella) flag, resolved by services/autopilot.ts isDriving().
    // tasks.autopilot (0052) is INTEGER NOT NULL DEFAULT 0, so an explicit off
    // cannot be told from never set; the tri-state lives in a new nullable
    // column instead: 'on', 'off', or null meaning follow the umbrella and then
    // the project. The old column stays for the shipped migration's sake and is
    // no longer read. Nobody could express explicit off before, so an old 1
    // backfills to 'on' and an old 0 stays null (follow), which under a project
    // default of off reads exactly as it did.
    description:
      'Adds the tri-state task Autopilot mode and the project Autopilot switch, pause reason and stuck policy.',
    up: database => {
      ensureColumn(database, 'tasks', 'autopilot_mode', 'TEXT');
      ensureColumn(database, 'projects', 'autopilot', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(database, 'projects', 'autopilot_paused_reason', 'TEXT');
      ensureColumn(database, 'projects', 'autopilot_when_stuck', "TEXT NOT NULL DEFAULT 'park'");
      const cols = database.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
      if (cols.some(c => c.name === 'autopilot') && cols.some(c => c.name === 'autopilot_mode')) {
        database.exec(`UPDATE tasks SET autopilot_mode = 'on' WHERE autopilot = 1 AND autopilot_mode IS NULL`);
      }
    },
  },
  addColumn(
    '0062-projects-auto-merge',
    // docs/autopilot-plan.md, Chunk C: its own on/off switch, default off, for
    // Friday merging a finished task's pull request itself (services/autoMerge.ts).
    // Deliberately separate from the Autopilot switch: it acts on any task of the
    // project, driven or not, and only what a person turns on is ever merged.
    'Whether Friday merges a finished task pull request itself once it reaches Review and counter_merge agrees.',
    'projects',
    'auto_merge',
    'INTEGER NOT NULL DEFAULT 0',
  ),
  {
    id: '0063-projects-autopilot-budgets',
    // docs/autopilot-plan.md, Chunk D: the per-feature caps on agent turns and on
    // wall-clock hours (null means no cap), and the circuit breaker's streak - the
    // JSON array of distinct task ids that failed or parked in a row on the
    // project (services/autopilotBreaker.ts). The plan names only the two caps;
    // the streak needs a home that survives a restart.
    description: 'Adds the Autopilot turn and hour caps and the circuit breaker streak to projects.',
    up: database => {
      ensureColumn(database, 'projects', 'autopilot_max_turns', 'INTEGER');
      ensureColumn(database, 'projects', 'autopilot_max_hours', 'INTEGER');
      ensureColumn(database, 'projects', 'autopilot_streak', "TEXT NOT NULL DEFAULT '[]'");
    },
  },
  {
    id: '0064-task-proposals',
    // docs/autopilot-plan.md, Chunk E: a task an agent drafted instead of doing
    // is a row here, not a task with a 'proposed' status - that would have
    // touched the board columns, the umbrella triggers, the scheduler and every
    // status list in the web. Created here too (not just in ./schema.ts) so a
    // database migrated in place still gets the table. The plan's id was 0064;
    // 0062 (auto-merge) and 0063 (budgets) belong to other chunks.
    description: 'Adds the table of tasks agents proposed, awaiting a person or the counter agent.',
    up: database => {
      database.exec(`CREATE TABLE IF NOT EXISTS task_proposals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    umbrella_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
    source_task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    source_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
    source_stage_id TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'stage',
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    depends_on TEXT NOT NULL DEFAULT '[]',
    blocks_me INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    created_task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    merged_into_task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    decided_by INTEGER,
    decided_via TEXT,
    reason TEXT NOT NULL DEFAULT '',
    decision_id INTEGER,
    created_at TEXT NOT NULL,
    decided_at TEXT
  )`);
      database.exec(`CREATE INDEX IF NOT EXISTS idx_task_proposals_umbrella ON task_proposals(umbrella_id, status)`);
      database.exec(`CREATE INDEX IF NOT EXISTS idx_task_proposals_project ON task_proposals(project_id, status)`);
    },
  },
  addColumn(
    '0065-decisions-reopened-at',
    // docs/autopilot-plan.md, Chunk G3: a person may reopen a decision the counter
    // agent made, which reruns its stage and leaves the question with them. The
    // stamp is what tells the counter agent to keep its hands off that question
    // and lets the decisions list show the decision as taken back. The plan's id;
    // ids only need to be unique and ascending, so it sits ahead of 0067 (Chunk D's turn count).
    'When a person took back a decision the counter agent made, so the question they are asked again stays theirs.',
    'decisions',
    'reopened_at',
    'TEXT',
  ),
  addColumn(
    '0066-tasks-shipped-at',
    // docs/autopilot-plan.md, Chunk G5: set once, when a feature's last child is
    // done and Friday posted the summary and the notification, so a task that is
    // reopened and finished again never announces the same feature twice.
    'When Friday announced that this feature (umbrella) shipped; null until then.',
    'tasks',
    'shipped_at',
    'TEXT',
  ),
  addColumn(
    '0067-runs-turns',
    // The plan says services/usage.ts already counts turns; it counts cost only.
    // The CLI reports num_turns on its result line, and every call charged to a
    // run adds it here, so a feature's turn cap has something to sum.
    'Agent turns a run has used, summed over every call charged to it (workers, judges, counter agents).',
    'runs',
    'turns',
    'INTEGER NOT NULL DEFAULT 0',
  ),
  {
    id: '0068-assistant-jobs',
    description:
      'One operator job per goal the assistant was asked to carry out on the computer, with its session, token, model, summary and cost (docs/cognitive-architecture-plan.md).',
    up: database => {
      database.exec(`CREATE TABLE IF NOT EXISTS assistant_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id INTEGER REFERENCES assistant_sessions(id) ON DELETE SET NULL,
    project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
    goal TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    token TEXT,
    claude_session_id TEXT,
    pid INTEGER,
    model TEXT NOT NULL DEFAULT '',
    attempt INTEGER NOT NULL DEFAULT 1,
    summary TEXT NOT NULL DEFAULT '',
    result TEXT NOT NULL DEFAULT '{}',
    skills_used TEXT NOT NULL DEFAULT '[]',
    memories_used TEXT NOT NULL DEFAULT '[]',
    cost_usd REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT
  )`);
      database.exec(`CREATE INDEX IF NOT EXISTS idx_assistant_jobs_user ON assistant_jobs(user_id, status)`);
    },
  },
  {
    id: '0069-tool-executions',
    description: 'Every tool call an operator job made or was refused, with the policy decision and the result.',
    up: database => {
      database.exec(`CREATE TABLE IF NOT EXISTS tool_executions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL REFERENCES assistant_jobs(id) ON DELETE CASCADE,
    tool TEXT NOT NULL,
    risk TEXT NOT NULL,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    input TEXT NOT NULL DEFAULT '{}',
    output TEXT NOT NULL DEFAULT '',
    image_path TEXT,
    ok INTEGER,
    duration_ms INTEGER,
    confirmation_id INTEGER,
    created_at TEXT NOT NULL,
    finished_at TEXT
  )`);
      database.exec(`CREATE INDEX IF NOT EXISTS idx_tool_executions_job ON tool_executions(job_id)`);
    },
  },
  {
    id: '0070-tool-confirmations',
    description: 'A tool call the policy held for a person to allow or deny before the job continues.',
    up: database => {
      database.exec(`CREATE TABLE IF NOT EXISTS tool_confirmations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL REFERENCES assistant_jobs(id) ON DELETE CASCADE,
    tool TEXT NOT NULL,
    input TEXT NOT NULL DEFAULT '{}',
    summary TEXT NOT NULL,
    verdict TEXT NOT NULL DEFAULT 'pending',
    decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    decided_at TEXT
  )`);
      database.exec(`CREATE INDEX IF NOT EXISTS idx_tool_confirmations_job ON tool_confirmations(job_id, verdict)`);
    },
  },
  {
    id: '0071-assistant-memories',
    description:
      'What the assistant remembers about a person and their machine: facts, preferences, episodes and relationships, ranked by importance and use (docs/cognitive-architecture-plan.md).',
    up: database => {
      database.exec(`CREATE TABLE IF NOT EXISTS assistant_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      keywords TEXT NOT NULL DEFAULT '[]',
      importance REAL NOT NULL DEFAULT 0.5,
      confidence REAL NOT NULL DEFAULT 0.6,
      times_used INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'turn',
      source_id INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      last_used_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
      database.exec(`CREATE INDEX IF NOT EXISTS idx_assistant_memories_user ON assistant_memories(user_id, status)`);
    },
  },
  {
    id: '0072-assistant-goals',
    description:
      "A person's active goals as the assistant tracks them: priority, deadline, next action and notes (docs/cognitive-architecture-plan.md).",
    up: database => {
      database.exec(`CREATE TABLE IF NOT EXISTS assistant_goals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      priority INTEGER NOT NULL DEFAULT 2,
      deadline TEXT,
      next_action TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    )`);
      database.exec(`CREATE INDEX IF NOT EXISTS idx_assistant_goals_user ON assistant_goals(user_id, status)`);
    },
  },
  {
    id: '0073-skills',
    description:
      'A reusable procedure the operator learned for a person, as markdown with a version and use counters (docs/cognitive-architecture-plan.md).',
    up: database => {
      database.exec(`CREATE TABLE IF NOT EXISTS skills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      keywords TEXT NOT NULL DEFAULT '[]',
      body TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active',
      times_used INTEGER NOT NULL DEFAULT 0,
      times_succeeded INTEGER NOT NULL DEFAULT 0,
      times_failed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
      database.exec(`CREATE INDEX IF NOT EXISTS idx_skills_user ON skills(user_id, status)`);
    },
  },
  {
    id: '0074-skill-versions',
    description: 'Every body a skill had or was proposed: who wrote it, why, and whether a person accepted it.',
    up: database => {
      database.exec(`CREATE TABLE IF NOT EXISTS skill_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      skill_id INTEGER NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      body TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'learner',
      status TEXT NOT NULL DEFAULT 'proposed',
      job_id INTEGER REFERENCES assistant_jobs(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      decided_at TEXT
    )`);
      database.exec(`CREATE INDEX IF NOT EXISTS idx_skill_versions_skill ON skill_versions(skill_id, version)`);
    },
  },
];

/**
 * Apply every migration this database has not recorded yet, each in its own
 * transaction, and record it. A database that already carries the columns simply
 * records the ids: every `up` is idempotent, so the first boot on this code is a
 * bookkeeping pass and the second boot does nothing at all.
 */
export function runMigrations(database: DatabaseSync = db): void {
  database.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);
  const applied = new Set(
    (database.prepare('SELECT id FROM schema_migrations').all() as { id: string }[]).map(r => r.id),
  );
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) continue;
    database.exec('BEGIN');
    try {
      migration.up(database);
      database.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(migration.id, nowIso());
      database.exec('COMMIT');
    } catch (err) {
      database.exec('ROLLBACK');
      throw err;
    }
  }
}
