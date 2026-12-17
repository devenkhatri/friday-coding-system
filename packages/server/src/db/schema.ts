import type { DatabaseSync } from 'node:sqlite';
import { db } from './connection.js';

// Every table this application knows about, as CREATE TABLE IF NOT EXISTS. This
// is the shape a brand new database gets in one shot; a database that already
// exists is brought up to it by the ordered list in ./migrations.ts, because
// CREATE TABLE IF NOT EXISTS never adds a column to a table that is already there.

// docs/video-plan.md, Sub-project 4: one row per media generation a video run
// asked for (services/media/jobs.ts). Shared with migration 0056-media-jobs so a
// database migrated in place gets exactly the table a fresh one does.
export const MEDIA_JOBS_TABLE = `CREATE TABLE IF NOT EXISTS media_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  stage_id TEXT,
  scene TEXT,
  kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  resolution TEXT,
  params TEXT NOT NULL,
  param_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  vendor_job_id TEXT,
  out_path TEXT NOT NULL,
  attachment_id INTEGER REFERENCES attachments(id) ON DELETE SET NULL,
  estimate_usd REAL NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  seconds REAL,
  cached INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_media_jobs_run ON media_jobs(run_id);
CREATE INDEX IF NOT EXISTS idx_media_jobs_cache ON media_jobs(project_id, provider, model, param_hash);
CREATE INDEX IF NOT EXISTS idx_media_jobs_status ON media_jobs(status);`;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT,
  role TEXT NOT NULL DEFAULT 'member',
  avatar_color TEXT NOT NULL DEFAULT '#6e8bff',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (
  token TEXT PRIMARY KEY,
  role TEXT NOT NULL DEFAULT 'member',
  project_id INTEGER,
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_by INTEGER
);
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  dir TEXT NOT NULL,
  created_by INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_members (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  PRIMARY KEY (project_id, user_id)
);
CREATE TABLE IF NOT EXISTS repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  default_branch TEXT NOT NULL,
  has_remote INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
-- A GitHub account connected to one project by one user. Per project so two
-- projects can use two accounts, per user so a teammate cannot clone through
-- someone else's token: they connect their own before anything is fetched.
CREATE TABLE IF NOT EXISTS github_connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  login TEXT NOT NULL,
  avatar_url TEXT,
  access_token TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (project_id, user_id)
);
CREATE TABLE IF NOT EXISTS labels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  UNIQUE (project_id, name)
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'backlog',
  priority TEXT NOT NULL DEFAULT 'P2',
  assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  workflow_id INTEGER REFERENCES workflows(id) ON DELETE SET NULL,
  position REAL NOT NULL DEFAULT 0,
  hold_run INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS task_repos (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, repo_id)
);
-- Task #79: an edge from a ticket to another ticket from the same whiteboard
-- breakdown that must land first - either the breakdown agent said so ('plan') or
-- two tickets were found to touch the same files after the fact ('overlap'). The
-- scheduler will not start a Ready task while an unfinished row points at it, so
-- tickets that would otherwise conflict on merge run one after another instead.
CREATE TABLE IF NOT EXISTS task_deps (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  reason TEXT NOT NULL DEFAULT 'plan',
  PRIMARY KEY (task_id, depends_on_id)
);
-- One snapshot of a task's title and description, each time either actually
-- changes. services/spec.ts is the only writer of this table and of
-- tasks.title/description; v1 is backfilled lazily onto the first change a
-- pre-existing task ever gets, so history is truthful without a migration script.
CREATE TABLE IF NOT EXISTS task_spec_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'edit',
  created_by INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE (task_id, version)
);
CREATE TABLE IF NOT EXISTS task_labels (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  label_id INTEGER NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, label_id)
);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'user',
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workflows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  definition TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'custom',
  origin_id TEXT,
  created_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  UNIQUE (project_id, name)
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  workflow_id INTEGER,
  workflow_name TEXT NOT NULL,
  workflow_def TEXT NOT NULL,
  status TEXT NOT NULL,
  stage_index INTEGER NOT NULL DEFAULT 0,
  stages TEXT NOT NULL,
  branch TEXT NOT NULL,
  worktree TEXT NOT NULL,
  base_branch TEXT,
  pr_url TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  error TEXT,
  started_by INTEGER,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  lessons_used TEXT,
  input TEXT
);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  stage_id TEXT NOT NULL,
  stage_index INTEGER NOT NULL,
  kind TEXT NOT NULL,
  question TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  context TEXT NOT NULL DEFAULT '',
  full_text TEXT,
  answer TEXT,
  answered_by INTEGER,
  created_at TEXT NOT NULL,
  answered_at TEXT
);
-- A file that belongs to something: a task, a whiteboard session, or a ticket
-- still being drafted. Content-addressed, so the same screenshot pasted into two
-- tickets is stored once and deleting one of them cannot blank the other.
--   owner_kind 'bucket' is the pre-creation case: the new-task form uploads
--   before the task exists, against a token it generated, and the files are
--   re-owned to the task when Create is pressed.
--   kind 'evidence' is produced by an agent to show its work; 'input' is a file
--   a person attached for the agent to read.
CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_kind TEXT NOT NULL,
  owner_id INTEGER NOT NULL DEFAULT 0,
  bucket TEXT,
  kind TEXT NOT NULL DEFAULT 'input',
  sha256 TEXT NOT NULL,
  filename TEXT NOT NULL,
  media_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  title TEXT,
  created_by INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_owner ON attachments(owner_kind, owner_id);
CREATE INDEX IF NOT EXISTS idx_attachments_bucket ON attachments(bucket);
-- Task #122: one row per checkpoint the counter agent decided in a person's
-- place on an Autopilot task (services/runner/autopilot.ts) - which questions
-- row it answered or left alone, what it decided, and why. Written 'pending'
-- before the agent is asked, so a restart mid-call finds the row and asks
-- again rather than losing the decision.
CREATE TABLE IF NOT EXISTS decisions (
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
);
CREATE INDEX IF NOT EXISTS idx_decisions_task ON decisions(task_id);
${MEDIA_JOBS_TABLE}
-- docs/autopilot-plan.md, Chunk E: a task an agent drafted instead of doing,
-- waiting to be accepted, rejected or merged into an existing task. Every task
-- a stage, a lead or a follow-up drafted has exactly one row here, whatever
-- happened to it.
CREATE TABLE IF NOT EXISTS task_proposals (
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
);
CREATE INDEX IF NOT EXISTS idx_task_proposals_umbrella ON task_proposals(umbrella_id, status);
CREATE INDEX IF NOT EXISTS idx_task_proposals_project ON task_proposals(project_id, status);
-- A project document: title, slug (the @doc: reference key) and a one-line
-- description. The file itself is the attachment row owned by ('doc', id).
CREATE TABLE IF NOT EXISTS docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_docs_project ON docs(project_id);
-- Something a human said to a run while it was running. A stage is never
-- interrupted mid-flight; the runner drains these at the next stage boundary,
-- which is the only moment it is safe to touch the worktree.
--   mode 'replan' sends the run back through its planning stage with the new
--   points, so the plan of record ends up describing the work that was done;
--   mode 'append' folds them into the brief the remaining stages read.
CREATE TABLE IF NOT EXISTS run_interventions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'append',
  status TEXT NOT NULL DEFAULT 'pending',
  created_by INTEGER,
  created_at TEXT NOT NULL,
  applied_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_run_interventions_run ON run_interventions(run_id, status);
-- Something a human said to a stage while it was running, delivered straight
-- to the agent's stdin instead of waiting for the next stage boundary. Never
-- rewinds anything - a point that must change the plan of record still goes
-- through run_interventions above.
--   mode 'now' folds the message in without disturbing the running turn;
--   'interrupt' ends the in-flight turn first, then sends it.
--   status walks pending -> sent (written to stdin) -> delivered (the CLI
--   replayed it back), or expired if the stage ended first, or failed if the
--   write itself failed. Nothing is left pending forever: whichever way a
--   stage ends, every message still pending or sent becomes an append
--   intervention so the next stage reads it.
CREATE TABLE IF NOT EXISTS run_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  stage_index INTEGER NOT NULL,
  stage_id TEXT NOT NULL,
  role TEXT,
  body TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'now',
  status TEXT NOT NULL DEFAULT 'pending',
  created_by INTEGER,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_run_messages_run ON run_messages(run_id, status);
-- A change asked for after the spec was written, kept apart from tasks.description
-- so hand-editing the spec can never corrupt the list and each point keeps its own
-- author, time, source and folded state. 'source' is one of manual, run_message,
-- intervention or followup. Only 'open' updates reach a run prompt; a 'folded' one
-- has already been written into the spec (folded_into_version records which one).
CREATE TABLE IF NOT EXISTS task_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  run_id INTEGER,
  status TEXT NOT NULL DEFAULT 'open',
  folded_into_version INTEGER,
  created_by INTEGER,
  created_at TEXT NOT NULL,
  folded_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_updates_task ON task_updates(task_id, status);
CREATE TABLE IF NOT EXISTS task_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER,
  type TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- What a verification stage recorded to show a flow working: named steps, each
-- with a screenshot and a moment in the recording, kept as its own set per run,
-- stage and check round so a rerun sits beside the one before it instead of
-- replacing it. The files themselves are attachments (kind 'evidence') tagged
-- with the set's id; the manifest holds the steps with their attachment ids.
CREATE TABLE IF NOT EXISTS evidence_sets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id INTEGER,
  stage_id TEXT NOT NULL,
  round INTEGER,
  status TEXT NOT NULL,
  flow TEXT NOT NULL,
  target TEXT,
  video_attachment_id INTEGER,
  manifest TEXT NOT NULL DEFAULT '{}',
  summary TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_sets_task ON evidence_sets(task_id);
CREATE TABLE IF NOT EXISTS followups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  instruction TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  run_id INTEGER,
  created_by INTEGER,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT 'sonnet',
  permission_mode TEXT NOT NULL DEFAULT 'default',
  claude_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  cost_usd REAL NOT NULL DEFAULT 0,
  created_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- Messages typed while a chat turn is still running. They wait here instead of in
-- chat_messages so the visible history stays exactly the turns that actually ran,
-- and each one starts its own turn, oldest first, as soon as the session frees up.
CREATE TABLE IF NOT EXISTS chat_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plan_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT 'sonnet',
  effort TEXT NOT NULL DEFAULT 'medium',
  claude_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  cost_usd REAL NOT NULL DEFAULT 0,
  created_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- survival across server restarts: the detached turn process and its output file
  pid INTEGER,
  out_file TEXT,
  out_offset INTEGER NOT NULL DEFAULT 0,
  attempt_started_at TEXT
);
CREATE TABLE IF NOT EXISTS plan_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES plan_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  questions TEXT,
  ready INTEGER NOT NULL DEFAULT 0,
  -- Sent while the turn it joined was still running, folded into that live turn
  -- instead of starting one of its own.
  injected INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
-- A blueprint's durable output: named topic documents the agent revises in place
-- across turns, reviewed through the same preview/raw toggle as a task spec.
CREATE TABLE IF NOT EXISTS plan_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES plan_sessions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'running',
  from_scratch INTEGER NOT NULL DEFAULT 0,
  input TEXT NOT NULL,
  draft TEXT,
  error TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_by INTEGER,
  attachment_bucket TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- A workflow an agent is drafting from a human's description ("describe it" on
-- the new-workflow page). Same shape of life as a task draft: a row the page
-- watches, live activity on the bus, and nothing saved as a workflow until the
-- human presses Save.
CREATE TABLE IF NOT EXISTS workflow_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'running',
  input TEXT NOT NULL,
  yaml TEXT,
  definition TEXT,
  error TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS repo_context (
  repo_id INTEGER PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE,
  inventory TEXT NOT NULL,
  digest TEXT,
  fingerprint TEXT NOT NULL,
  conventions_hash TEXT NOT NULL DEFAULT '',
  synced_at TEXT NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0,
  error TEXT
);
CREATE TABLE IF NOT EXISTS code_map (
  repo_id INTEGER PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE,
  synced_at TEXT,
  synced_sha TEXT,
  pushed INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  error TEXT
);
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL,
  run_id INTEGER NOT NULL,
  stage_id TEXT,
  workflow_name TEXT,
  kind TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  symptom TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  resolution TEXT,
  resolved_run_id INTEGER,
  resolved_at TEXT,
  reflected INTEGER NOT NULL DEFAULT 0,
  lesson_id INTEGER,
  escalated_task_id INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lessons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  tier TEXT NOT NULL,
  situation TEXT NOT NULL,
  symptom TEXT NOT NULL DEFAULT '',
  rule TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '{}',
  fingerprint TEXT,
  confidence REAL NOT NULL DEFAULT 0.6,
  times_seen INTEGER NOT NULL DEFAULT 1,
  times_helped INTEGER NOT NULL DEFAULT 0,
  times_failed INTEGER NOT NULL DEFAULT 0,
  evidence TEXT NOT NULL DEFAULT '[]',
  provenance TEXT NOT NULL DEFAULT 'post-mortem',
  status TEXT NOT NULL DEFAULT 'active',
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS assistant_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  claude_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS assistant_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES assistant_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  actions TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS assistant_corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id INTEGER,
  said TEXT NOT NULL,
  friday_did TEXT NOT NULL,
  meant TEXT NOT NULL,
  lesson_id INTEGER,
  reflected INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS assistant_jobs (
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
);
CREATE TABLE IF NOT EXISTS tool_executions (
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
);
CREATE TABLE IF NOT EXISTS tool_confirmations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES assistant_jobs(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  input TEXT NOT NULL DEFAULT '{}',
  summary TEXT NOT NULL,
  verdict TEXT NOT NULL DEFAULT 'pending',
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE TABLE IF NOT EXISTS assistant_memories (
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
);
CREATE TABLE IF NOT EXISTS assistant_goals (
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
);
CREATE TABLE IF NOT EXISTS skills (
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
);
CREATE TABLE IF NOT EXISTS skill_versions (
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
);
CREATE INDEX IF NOT EXISTS idx_assistant_corrections_user ON assistant_corrections(user_id, reflected);
CREATE INDEX IF NOT EXISTS idx_assistant_jobs_user ON assistant_jobs(user_id, status);
CREATE INDEX IF NOT EXISTS idx_tool_executions_job ON tool_executions(job_id);
CREATE INDEX IF NOT EXISTS idx_tool_confirmations_job ON tool_confirmations(job_id, verdict);
CREATE INDEX IF NOT EXISTS idx_assistant_memories_user ON assistant_memories(user_id, status);
CREATE INDEX IF NOT EXISTS idx_assistant_goals_user ON assistant_goals(user_id, status);
CREATE INDEX IF NOT EXISTS idx_skills_user ON skills(user_id, status);
CREATE INDEX IF NOT EXISTS idx_skill_versions_skill ON skill_versions(skill_id, version);
CREATE INDEX IF NOT EXISTS idx_assistant_sessions_user ON assistant_sessions(user_id, status);
CREATE INDEX IF NOT EXISTS idx_assistant_turns_session ON assistant_turns(session_id);
CREATE INDEX IF NOT EXISTS idx_incidents_project ON incidents(project_id, fingerprint);
CREATE INDEX IF NOT EXISTS idx_incidents_run ON incidents(run_id);
CREATE INDEX IF NOT EXISTS idx_lessons_project ON lessons(project_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, status);
CREATE INDEX IF NOT EXISTS idx_task_repos_task ON task_repos(task_id);
CREATE INDEX IF NOT EXISTS idx_task_deps_task ON task_deps(task_id);
CREATE INDEX IF NOT EXISTS idx_task_deps_depends_on ON task_deps(depends_on_id);
CREATE INDEX IF NOT EXISTS idx_task_spec_versions_task ON task_spec_versions(task_id, version);
CREATE INDEX IF NOT EXISTS idx_task_drafts_project ON task_drafts(project_id, status);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id);
CREATE INDEX IF NOT EXISTS idx_questions_task ON questions(task_id);
CREATE INDEX IF NOT EXISTS idx_activity_task ON task_activity(task_id);
CREATE INDEX IF NOT EXISTS idx_comments_task ON comments(task_id);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_project ON chat_sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id);
CREATE INDEX IF NOT EXISTS idx_chat_queue_session ON chat_queue(session_id);
CREATE INDEX IF NOT EXISTS idx_plan_sessions_project ON plan_sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_plan_messages_session ON plan_messages(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_files_session_name ON plan_files(session_id, name);
CREATE INDEX IF NOT EXISTS idx_github_connections_project ON github_connections(project_id);
-- One row per migration in ./migrations.ts that has been applied to this
-- database, so a boot only has to consider the ones it has never run. Created
-- here for a fresh database and, for a database from before this table existed,
-- by runMigrations() itself before it consults the list.
CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);
`;

export function applySchema(database: DatabaseSync = db): void {
  database.exec(SCHEMA);
}
