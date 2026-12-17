// One TypeScript interface per SQLite table (./schema.ts and the migration list
// in ./migrations.ts are the source of truth - read those before touching this
// file).
//
// Column names are kept exactly as they appear in SQL (snake_case). These
// interfaces describe a row as it comes back from the database: every column
// the table has is present, and a column's `| null` reflects whether SQLite
// can actually hand back NULL for it (no NOT NULL and no DEFAULT). A TEXT
// column that holds JSON stays typed as `string` - parsing it is the caller's
// job through parseJson() in ../db.ts. An INTEGER column used as a boolean is
// typed `number` and commented "0 or 1" rather than given its own boolean type,
// since that is what SQLite actually stores and returns.
//
// tasks.repo_id existed in an early schema and was dropped by migrateSchema()
// in favor of the task_repos join table, so it does not appear on TaskRow.

/** Keys of T that are missing from the tuple K - `never` when K is exhaustive. */
type Missing<T, K extends readonly PropertyKey[]> = Exclude<keyof T, K[number]>;

/**
 * Curried helper: `columns<FooRow>()([...])` only type-checks when the array
 * lists every key of FooRow and nothing else. TypeScript rejects a key that
 * isn't on the interface through K's own constraint, and rejects a list that
 * misses a key through the Missing<T, K> check below (an incomplete list
 * collapses the parameter type to `never`, so passing an actual array fails).
 */
function columns<T>() {
  return function <const K extends readonly (keyof T)[]>(
    keys: K & ([Missing<T, K>] extends [never] ? unknown : never),
  ): K {
    return keys;
  };
}

export interface UserRow {
  id: number;
  email: string;
  name: string;
  password_hash: string | null;
  role: string;
  avatar_color: string;
  created_at: string;
}

export interface SessionRow {
  token: string;
  user_id: number;
  created_at: string;
  expires_at: string;
}

export interface InviteRow {
  token: string;
  role: string;
  project_id: number | null;
  created_by: number;
  created_at: string;
  expires_at: string;
  used_by: number | null;
}

export interface ProjectRow {
  id: number;
  name: string;
  dir: string;
  created_by: number | null;
  created_at: string;
  // 0 or 1
  auto_run: number;
  max_concurrent: number;
  max_run_cost: number;
  // Optional short code (e.g. "FRI") prefixed onto per-project task numbers for display.
  prefix: string | null;
  // Where the project's files live; null keeps the default slot under PROJECTS_DIR.
  root_path: string | null;
  // The GitHub account this project's branches, pushes and PRs go out as; null uses
  // whichever account gh has active.
  github_account: string | null;
  // The repo a new task targets when nobody picks one.
  default_repo_id: number | null;
  // 0 or 1: skips the manual approval step on a workflow's plan-stage questions.
  auto_approve_plans: number;
  // How to start this project's product for a verification stage, as JSON (see
  // services/verification.ts). Null means a stage works it out in the run instead
  // (services/verificationDiscovery.ts), not that no stage can drive the product.
  verification: string | null;
  // Which MCP servers a project's agents may use, and through which they may write.
  mcp: string | null;
  // The workflow a new task starts on when nobody picks one; null means Friday
  // guesses (the project's Feature workflow, then the first by name).
  default_workflow_id: number | null;
  // The project's media choices and per-run media budget as JSON
  // (ProjectVideoSettings in @friday/shared); null is no provider chosen.
  video: string | null;
  // 'squash' | 'merge' | 'rebase': how a pull request of this project is merged.
  merge_method: string;
  // 0 or 1: Autopilot for every task of the project that does not say otherwise
  // (services/autopilot.ts isDriving). Turning it on also turns auto_run on.
  autopilot: number;
  // Why the circuit breaker paused Autopilot on this project; null when it is not
  // paused. While set, no task on the project is driven.
  autopilot_paused_reason: string | null;
  // 'park' | 'decide': what the counter agent does when it cannot decide safely.
  autopilot_when_stuck: string;
  // Per-feature caps (Chunk D): agent turns and wall-clock hours over one umbrella's
  // runs; null means no cap.
  autopilot_max_turns: number | null;
  autopilot_max_hours: number | null;
  // JSON number[]: distinct task ids that failed or parked in a row (the breaker).
  autopilot_streak: string;
  // 0 or 1: Friday merges a task's pull request itself when it reaches Review
  // and counter_merge agrees (services/autoMerge.ts). Independent of Autopilot.
  auto_merge: number;
}

export interface ProjectMemberRow {
  project_id: number;
  user_id: number;
  role: string;
}

export interface RepoRow {
  id: number;
  project_id: number;
  name: string;
  path: string;
  default_branch: string;
  // 0 or 1
  has_remote: number;
  created_at: string;
  // full_name/clone_url/source/is_reference: repos included from a connected GitHub
  // account carry their owner/name and clone URL; a reference repo lives outside the
  // project folder and is never cloned into it.
  full_name: string | null;
  clone_url: string | null;
  source: string;
  // 0 or 1
  is_reference: number;
  last_synced_at: string | null;
  // What part of the product this repository is (backend, web, mobile, library,
  // infra, other), or null until Friday proposes one or a person sets it; the
  // ids of the project's other repositories it consumes, as a JSON list; and
  // whether a person saved the role ('set') or the sync only proposed it
  // ('proposed'). See docs/product-tasks-plan.md, Phase 1.
  role: string | null;
  consumes: string;
  role_source: string;
}

// A GitHub account connected to one project by one user. Per project so two
// projects can use two accounts, per user so a teammate cannot clone through
// someone else's token: they connect their own before anything is fetched.
export interface GithubConnectionRow {
  id: number;
  project_id: number;
  user_id: number;
  login: string;
  avatar_url: string | null;
  access_token: string;
  scope: string;
  created_at: string;
}

export interface LabelRow {
  id: number;
  project_id: number;
  name: string;
  color: string;
}

export interface TaskRow {
  id: number;
  project_id: number;
  parent_id: number | null;
  title: string;
  description: string;
  status: string;
  priority: string;
  assignee_id: number | null;
  workflow_id: number | null;
  // 'light' | 'standard' | 'deep' (EFFORT_LEVELS in @friday/shared): how much
  // thinking this task is worth, which shifts each stage's rung on the project's
  // model ladder as that stage starts.
  effort_level: string;
  // Task #122: the legacy 0/1 switch. Neither read nor written since migration
  // 0061; autopilot_mode below replaces it.
  autopilot: number;
  // 'on' | 'off' | null: this task's own Autopilot setting, null meaning follow
  // its umbrella and then its project (services/autopilot.ts isDriving).
  autopilot_mode: string | null;
  // 0066: when Friday announced this feature (umbrella) shipped; null until then.
  shipped_at: string | null;
  position: number;
  // Set whenever a done task leaves 'done', so the scheduler doesn't silently
  // restart it; cleared by an explicit reopen or start. 0 or 1.
  hold_run: number;
  created_by: number | null;
  created_at: string;
  updated_at: string | null;
  due_date: string | null;
  // Which whiteboard a ticket came from; null on a hand-typed task or one created
  // outside Plan Mode.
  plan_session_id: number | null;
  // `<instance uuid>:<source task id>` for a task that arrived through import,
  // so a second import of the same export is recognised and can be offered a
  // skip. Null for every task created on this instance.
  origin: string | null;
}

export interface TaskRepoRow {
  task_id: number;
  repo_id: number;
}

// An edge from a ticket to another ticket from the same whiteboard breakdown that
// must land first, so the scheduler never runs two tickets that would conflict on
// merge at the same time.
export interface TaskDepRow {
  task_id: number;
  depends_on_id: number;
  reason: string;
}

// One snapshot of a task's title and description, each time either actually
// changes. services/spec.ts is the only writer of this table and of
// tasks.title/description.
export interface TaskSpecVersionRow {
  id: number;
  task_id: number;
  version: number;
  title: string;
  description: string;
  reason: string;
  source: string;
  created_by: number | null;
  created_at: string;
}

export interface TaskLabelRow {
  task_id: number;
  label_id: number;
}

export interface CommentRow {
  id: number;
  task_id: number;
  kind: string;
  user_id: number | null;
  body: string;
  created_at: string;
  // Filled only for an imported comment whose author has no user row here; null
  // for every comment written on this instance, where user_id already names them.
  author_name: string | null;
}

export interface WorkflowRow {
  id: number;
  project_id: number;
  name: string;
  description: string;
  definition: string;
  source: string;
  origin_id: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string | null;
}

export interface RunRow {
  id: number;
  task_id: number;
  project_id: number;
  // Null for a project-scope run, which works in a task workspace that holds
  // every repository rather than in one repository's worktree.
  repo_id: number | null;
  // 'repo' or 'project'. See docs/product-tasks-plan.md, Phase 2.
  scope: string;
  // The task workspace directory of a project-scope run; null for a repo run.
  workspace: string | null;
  workflow_id: number | null;
  workflow_name: string;
  workflow_def: string;
  status: string;
  stage_index: number;
  stages: string;
  branch: string;
  worktree: string;
  base_branch: string | null;
  pr_url: string | null;
  cost_usd: number;
  // Agent turns used across every call charged to this run.
  turns: number;
  error: string | null;
  started_by: number | null;
  started_at: string;
  finished_at: string | null;
  // Ids of the failure lessons injected into this run's prompts, as JSON number[],
  // so the learning loop can tell which lessons preceded a success or a recurrence.
  lessons_used: string | null;
  // The exact text sent to the agent to start the run (the task's spec, or the
  // follow-up instructions), frozen at run creation.
  input: string | null;
  diff_stat: string | null;
  // 0 or 1
  budget_waived: number;
  // Characters of static context this run's prompts carried, summed across every
  // stage (contextBlocks adds to this whenever it is not building a preview).
  context_chars: number;
  // The task status this run restores when it ends, in place of the 'review' a
  // success normally means and the 'ready' a failure or a cancel does. Null on
  // every ordinary run; set by one started against work that was already
  // finished, so recording evidence for a 'done' task leaves it done.
  resume_status: string | null;
  // The secret a video stage's friday-media shim authenticates with; issued
  // when the run starts, null once it has ended (services/media/token.ts).
  token: string | null;
}

export interface QuestionRow {
  id: number;
  task_id: number;
  run_id: number;
  stage_id: string;
  stage_index: number;
  kind: string;
  question: string;
  options: string;
  context: string;
  full_text: string | null;
  answer: string | null;
  answered_by: number | null;
  created_at: string;
  answered_at: string | null;
  // The plan stage's inline questions (FRIDAY_PLAN_QUESTIONS), as JSON PlanQuestion[]
  // with a "selected" index folded in once answered; null when the plan asked nothing.
  plan_questions: string | null;
}

// A file that belongs to something: a task, a whiteboard session, or a ticket still
// being drafted. Content-addressed, so the same screenshot pasted into two tickets
// is stored once. owner_kind 'bucket' is the pre-creation case; kind 'evidence' is
// produced by an agent to show its work, 'input' is a file a person attached.
export interface AttachmentRow {
  id: number;
  owner_kind: string;
  owner_id: number;
  bucket: string | null;
  kind: string;
  sha256: string;
  filename: string;
  media_type: string;
  bytes: number;
  title: string | null;
  created_by: number | null;
  created_at: string;
  // run_id/stage_id/round/set_id: ties evidence to the run, stage and check round
  // that produced it, and to its set when it came from a recorded flow. Older rows
  // keep nulls.
  run_id: number | null;
  stage_id: string | null;
  round: number | null;
  set_id: number | null;
  // Input only: when this file went out with a message, and which run message
  // carried it. sent_at null means it is still staged in the composer, waiting
  // for the next message; message_id is null for everything but a file sent to
  // a live run.
  sent_at: string | null;
  message_id: number | null;
}

// A project document: title, slug (the @doc: reference key) and a one-line
// description. The file itself is the attachment row owned by ('doc', id).
export interface DocRow {
  id: number;
  project_id: number;
  slug: string;
  title: string;
  description: string;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  // docs/workflow-simplification-plan.md, Phase 4: 'reference' or 'plan', and
  // the umbrella a plan was broken down into (null until it is converted).
  kind: string;
  umbrella_task_id: number | null;
  // docs/video-plan.md, Sub-project 1: the brand-kit part of a brand document,
  // null on every other kind.
  part: string | null;
}

// Something a human said to a run while it was running, drained at the next stage
// boundary. mode 'replan' sends the run back through its planning stage; 'append'
// folds the message into the brief the remaining stages read.
export interface RunInterventionRow {
  id: number;
  run_id: number;
  task_id: number;
  body: string;
  mode: string;
  status: string;
  created_by: number | null;
  created_at: string;
  applied_at: string | null;
  // The stage this message is held for (docs/task-chat-plan.md); null means the
  // next stage boundary, whichever stage that turns out to be.
  stage_id: string | null;
}

// Something a human said to a stage while it was running, delivered straight to
// the agent's stdin instead of waiting for the next stage boundary. mode 'now'
// folds the message in without disturbing the running turn; 'interrupt' ends the
// in-flight turn first. status walks pending -> sent -> delivered, or expired/failed.
export interface RunMessageRow {
  id: number;
  run_id: number;
  task_id: number;
  stage_index: number;
  stage_id: string;
  role: string | null;
  body: string;
  mode: string;
  status: string;
  created_by: number | null;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
}

// A change asked for after the spec was written, kept apart from tasks.description
// so hand-editing the spec can never corrupt the list. Only 'open' updates reach a
// run prompt; a 'folded' one has already been written into the spec.
export interface TaskUpdateRow {
  id: number;
  task_id: number;
  body: string;
  source: string;
  run_id: number | null;
  status: string;
  folded_into_version: number | null;
  created_by: number | null;
  created_at: string;
  folded_at: string | null;
}

// Task #122: one checkpoint the counter agent decided (or is deciding, or left
// for a person) on an Autopilot task. kind is 'gate' | 'question' | 'check';
// verdict is 'pending' until the agent answers, then one of approve | reject |
// answer | guide | park (DECISION_VERDICTS in @friday/shared).
export interface DecisionRow {
  id: number;
  project_id: number;
  task_id: number;
  run_id: number | null;
  question_id: number | null;
  stage_id: string;
  kind: string;
  verdict: string;
  answer: string | null;
  reasoning: string;
  cost_usd: number;
  created_at: string;
  decided_at: string | null;
  // 0065: when a person took the decision back (services/autopilotReopen.ts).
  reopened_at: string | null;
}

// docs/autopilot-plan.md, Chunk E: a task an agent drafted. status is pending |
// accepted | rejected | merged; source is stage | lead_spawn | follow_up;
// depends_on is JSON text (task ids and "proposal:<id>" entries).
export interface TaskProposalRow {
  id: number;
  project_id: number;
  umbrella_id: number | null;
  source_task_id: number;
  source_run_id: number | null;
  source_stage_id: string;
  source: string;
  title: string;
  description: string;
  depends_on: string;
  blocks_me: number;
  status: string;
  created_task_id: number | null;
  merged_into_task_id: number | null;
  decided_by: number | null;
  decided_via: string | null;
  reason: string;
  decision_id: number | null;
  created_at: string;
  decided_at: string | null;
}

// One media generation a video run asked for (services/media/jobs.ts). status
// is 'pending' | 'running' | 'done' | 'failed'; params is the normalized request
// as JSON, param_hash what the cache matches on; estimate_usd counts against the
// run's budget until cost_usd replaces it; cached is 0 or 1.
export interface MediaJobRow {
  id: number;
  project_id: number;
  task_id: number;
  run_id: number | null;
  stage_id: string | null;
  scene: string | null;
  kind: string;
  provider: string;
  model: string;
  resolution: string | null;
  params: string;
  param_hash: string;
  status: string;
  vendor_job_id: string | null;
  out_path: string;
  attachment_id: number | null;
  estimate_usd: number;
  cost_usd: number;
  seconds: number | null;
  cached: number;
  error: string | null;
  error_code: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface TaskActivityRow {
  id: number;
  task_id: number;
  user_id: number | null;
  type: string;
  data: string;
  created_at: string;
}

export interface SettingRow {
  key: string;
  value: string;
}

// What a verification stage recorded to show a flow working: named steps, each
// with a screenshot and a moment in the recording, kept as its own set per run,
// stage and check round. The manifest holds the steps with their attachment ids.
export interface EvidenceSetRow {
  id: number;
  task_id: number;
  run_id: number | null;
  stage_id: string;
  round: number | null;
  status: string;
  flow: string;
  target: string | null;
  video_attachment_id: number | null;
  manifest: string;
  summary: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  // One recording per flow pinned as the baseline. 0 or 1.
  baseline: number;
  // How far a later recording drifted from the pinned baseline.
  drift: string | null;
}

export interface FollowupRow {
  id: number;
  task_id: number;
  instruction: string;
  status: string;
  run_id: number | null;
  created_by: number | null;
  created_at: string;
  finished_at: string | null;
  // Re-records the flows once a follow-up from the box at the bottom of the task has applied. 0 or 1.
  reverify: number;
}

export interface PushSubscriptionRow {
  id: number;
  user_id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at: string;
}

export interface ChatSessionRow {
  id: number;
  project_id: number;
  name: string;
  model: string;
  permission_mode: string;
  claude_session_id: string | null;
  status: string;
  cost_usd: number;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  // How hard a chat session thinks per reply, the same ladder whiteboards use.
  effort: string;
}

export interface ChatMessageRow {
  id: number;
  session_id: number;
  role: string;
  content: string;
  created_at: string;
  // Sent while an already-running turn was still going, folded into it instead of
  // starting its own. 0 or 1.
  injected: number;
}

// Messages typed while a chat turn is still running, so the visible history stays
// exactly the turns that ran; each one starts its own turn once the session frees up.
export interface ChatQueueRow {
  id: number;
  session_id: number;
  content: string;
  created_at: string;
}

export interface PlanSessionRow {
  id: number;
  project_id: number;
  name: string;
  model: string;
  effort: string;
  claude_session_id: string | null;
  status: string;
  cost_usd: number;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  // pid/out_file/out_offset/attempt_started_at: survival across server restarts -
  // the detached turn process and its output file.
  pid: number | null;
  out_file: string | null;
  out_offset: number;
  attempt_started_at: string | null;
  // docs/workflow-simplification-plan.md, Phase 4: the plan document this
  // session was started from, for the ones the Docs tab creates silently. Null
  // for every whiteboard session a person opened themselves.
  doc_id: number | null;
}

export interface PlanMessageRow {
  id: number;
  session_id: number;
  role: string;
  content: string;
  // The suggested answers a plan reply offers, as JSON; null on a reply that asks nothing.
  questions: string | null;
  // Whether the reply declared the plan ready to break down into tasks. 0 or 1.
  ready: number;
  // Sent while the turn it joined was still running, folded into that live turn
  // instead of starting one of its own. 0 or 1.
  injected: number;
  created_at: string;
}

// A blueprint's durable output: named topic documents the agent revises in place
// across turns, reviewed through the same preview/raw toggle as a task spec.
export interface PlanFileRow {
  id: number;
  session_id: number;
  name: string;
  content: string;
  created_at: string;
  updated_at: string;
}

export interface TaskDraftRow {
  id: number;
  project_id: number;
  status: string;
  // 0 or 1
  from_scratch: number;
  input: string;
  draft: string | null;
  error: string | null;
  cost_usd: number;
  created_by: number | null;
  // The bucket token the draft's pre-upload attachments are held against, so a
  // failed draft can still be retried against the same files.
  attachment_bucket: string | null;
  created_at: string;
  updated_at: string;
}

// A workflow an agent is drafting from a human's description ("describe it" on the
// new-workflow page). Nothing is saved as a workflow until the human presses Save.
export interface WorkflowDraftRow {
  id: number;
  project_id: number;
  status: string;
  input: string;
  yaml: string | null;
  definition: string | null;
  error: string | null;
  cost_usd: number;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface RepoContextRow {
  repo_id: number;
  inventory: string;
  digest: string | null;
  fingerprint: string;
  conventions_hash: string;
  synced_at: string;
  cost_usd: number;
  error: string | null;
  // The interface manifest (routes, API calls made, or exported surface, by
  // role) and the hash over the files it was read from, redone only when that
  // hash changes - the same pairing as digest and conventions_hash.
  manifest: string | null;
  manifest_hash: string;
}

// The code map's last sync per repository (docs/code-map-plan.md). Whether a
// map exists and how stale it is are read live from the repository, never
// stored; this row only remembers what the last sync did and cost.
export interface CodeMapRow {
  repo_id: number;
  synced_at: string | null;
  synced_sha: string | null;
  pushed: number;
  cost_usd: number;
  error: string | null;
}
export interface IncidentRow {
  id: number;
  project_id: number;
  task_id: number;
  run_id: number;
  stage_id: string | null;
  workflow_name: string | null;
  kind: string;
  attempt: number;
  symptom: string;
  fingerprint: string;
  resolution: string | null;
  resolved_run_id: number | null;
  resolved_at: string | null;
  // 0 or 1
  reflected: number;
  lesson_id: number | null;
  escalated_task_id: number | null;
  created_at: string;
}

export interface LessonRow {
  id: number;
  project_id: number | null;
  tier: string;
  situation: string;
  symptom: string;
  rule: string;
  scope: string;
  fingerprint: string | null;
  confidence: number;
  times_seen: number;
  times_helped: number;
  times_failed: number;
  // How often this lesson was injected into a stage prompt, and how often a stage
  // result named it among the ones it actually followed.
  times_injected: number;
  times_applied: number;
  evidence: string;
  provenance: string;
  status: string;
  // A closed-vocabulary category (docs/memory-categories-plan.md); null until the
  // boot backfill or a writer classifies it.
  category: string | null;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AssistantSessionRow {
  id: number;
  user_id: number;
  claude_session_id: string | null;
  status: string;
  cost_usd: number;
  created_at: string;
  updated_at: string;
}

export interface AssistantTurnRow {
  id: number;
  session_id: number;
  role: string;
  text: string;
  actions: string | null;
  created_at: string;
}

export interface AssistantCorrectionRow {
  id: number;
  user_id: number;
  session_id: number | null;
  said: string;
  friday_did: string;
  meant: string;
  lesson_id: number | null;
  // 0 or 1
  reflected: number;
  created_at: string;
}

export interface AssistantJobRow {
  id: number;
  user_id: number;
  session_id: number | null;
  project_id: number | null;
  goal: string;
  status: string;
  token: string | null;
  claude_session_id: string | null;
  pid: number | null;
  model: string;
  attempt: number;
  summary: string;
  result: string;
  skills_used: string;
  memories_used: string;
  cost_usd: number;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface ToolExecutionRow {
  id: number;
  job_id: number;
  tool: string;
  risk: string;
  decision: string;
  reason: string;
  input: string;
  output: string;
  image_path: string | null;
  ok: number | null;
  duration_ms: number | null;
  confirmation_id: number | null;
  created_at: string;
  finished_at: string | null;
}

export interface ToolConfirmationRow {
  id: number;
  job_id: number;
  tool: string;
  input: string;
  summary: string;
  verdict: string;
  decided_by: number | null;
  created_at: string;
  decided_at: string | null;
}

/** One thing the assistant remembers about a person (docs/cognitive-architecture-plan.md). */
export interface AssistantMemoryRow {
  id: number;
  user_id: number;
  kind: string;
  text: string;
  keywords: string;
  importance: number;
  confidence: number;
  times_used: number;
  source: string;
  source_id: number | null;
  status: string;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

/** One thing a person is working toward, as the assistant tracks it (docs/cognitive-architecture-plan.md). */
export interface AssistantGoalRow {
  id: number;
  user_id: number;
  project_id: number | null;
  task_id: number | null;
  title: string;
  status: string;
  priority: number;
  deadline: string | null;
  next_action: string;
  notes: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

/** A reusable procedure the operator learned for a person, as markdown with a version and use counters (docs/cognitive-architecture-plan.md). */
export interface SkillRow {
  id: number;
  user_id: number;
  name: string;
  description: string;
  keywords: string;
  body: string;
  version: number;
  status: string;
  times_used: number;
  times_succeeded: number;
  times_failed: number;
  created_at: string;
  updated_at: string;
}

/** Every body a skill had or was proposed: who wrote it, why, and whether a person accepted it. */
export interface SkillVersionRow {
  id: number;
  skill_id: number;
  version: number;
  body: string;
  reason: string;
  source: string;
  status: string;
  job_id: number | null;
  created_at: string;
  decided_at: string | null;
}

/** One applied migration from db/migrations.ts. */
export interface SchemaMigrationRow {
  id: string;
  applied_at: string;
}

export const TABLES = {
  users: columns<UserRow>()(['id', 'email', 'name', 'password_hash', 'role', 'avatar_color', 'created_at'] as const),
  sessions: columns<SessionRow>()(['token', 'user_id', 'created_at', 'expires_at'] as const),
  invites: columns<InviteRow>()([
    'token',
    'role',
    'project_id',
    'created_by',
    'created_at',
    'expires_at',
    'used_by',
  ] as const),
  projects: columns<ProjectRow>()([
    'id',
    'name',
    'dir',
    'created_by',
    'created_at',
    'auto_run',
    'max_concurrent',
    'max_run_cost',
    'prefix',
    'root_path',
    'github_account',
    'default_repo_id',
    'auto_approve_plans',
    'verification',
    'mcp',
    'default_workflow_id',
    'video',
    'merge_method',
    'autopilot',
    'autopilot_paused_reason',
    'autopilot_when_stuck',
    'autopilot_max_turns',
    'autopilot_max_hours',
    'autopilot_streak',
    'auto_merge',
  ] as const),
  project_members: columns<ProjectMemberRow>()(['project_id', 'user_id', 'role'] as const),
  repos: columns<RepoRow>()([
    'id',
    'project_id',
    'name',
    'path',
    'default_branch',
    'has_remote',
    'created_at',
    'full_name',
    'clone_url',
    'source',
    'is_reference',
    'last_synced_at',
    'role',
    'consumes',
    'role_source',
  ] as const),
  github_connections: columns<GithubConnectionRow>()([
    'id',
    'project_id',
    'user_id',
    'login',
    'avatar_url',
    'access_token',
    'scope',
    'created_at',
  ] as const),
  labels: columns<LabelRow>()(['id', 'project_id', 'name', 'color'] as const),
  tasks: columns<TaskRow>()([
    'id',
    'project_id',
    'parent_id',
    'title',
    'description',
    'status',
    'priority',
    'assignee_id',
    'workflow_id',
    'effort_level',
    'position',
    'hold_run',
    'created_by',
    'created_at',
    'updated_at',
    'due_date',
    'plan_session_id',
    'origin',
    'autopilot',
    'autopilot_mode',
    'shipped_at',
  ] as const),
  task_repos: columns<TaskRepoRow>()(['task_id', 'repo_id'] as const),
  task_deps: columns<TaskDepRow>()(['task_id', 'depends_on_id', 'reason'] as const),
  task_spec_versions: columns<TaskSpecVersionRow>()([
    'id',
    'task_id',
    'version',
    'title',
    'description',
    'reason',
    'source',
    'created_by',
    'created_at',
  ] as const),
  task_labels: columns<TaskLabelRow>()(['task_id', 'label_id'] as const),
  comments: columns<CommentRow>()(['id', 'task_id', 'kind', 'user_id', 'body', 'created_at', 'author_name'] as const),
  workflows: columns<WorkflowRow>()([
    'id',
    'project_id',
    'name',
    'description',
    'definition',
    'source',
    'origin_id',
    'created_by',
    'created_at',
    'updated_at',
  ] as const),
  runs: columns<RunRow>()([
    'id',
    'task_id',
    'project_id',
    'repo_id',
    'workflow_id',
    'workflow_name',
    'workflow_def',
    'status',
    'stage_index',
    'stages',
    'branch',
    'worktree',
    'base_branch',
    'pr_url',
    'cost_usd',
    'error',
    'started_by',
    'started_at',
    'finished_at',
    'turns',
    'lessons_used',
    'input',
    'diff_stat',
    'budget_waived',
    'context_chars',
    'scope',
    'workspace',
    'resume_status',
    'token',
  ] as const),
  questions: columns<QuestionRow>()([
    'id',
    'task_id',
    'run_id',
    'stage_id',
    'stage_index',
    'kind',
    'question',
    'options',
    'context',
    'full_text',
    'answer',
    'answered_by',
    'created_at',
    'answered_at',
    'plan_questions',
  ] as const),
  attachments: columns<AttachmentRow>()([
    'id',
    'owner_kind',
    'owner_id',
    'bucket',
    'kind',
    'sha256',
    'filename',
    'media_type',
    'bytes',
    'title',
    'created_by',
    'created_at',
    'run_id',
    'stage_id',
    'round',
    'set_id',
    'sent_at',
    'message_id',
  ] as const),
  docs: columns<DocRow>()([
    'id',
    'project_id',
    'slug',
    'title',
    'description',
    'created_by',
    'created_at',
    'updated_at',
    'kind',
    'umbrella_task_id',
    'part',
  ] as const),
  run_interventions: columns<RunInterventionRow>()([
    'id',
    'run_id',
    'task_id',
    'body',
    'mode',
    'status',
    'created_by',
    'created_at',
    'applied_at',
    'stage_id',
  ] as const),
  run_messages: columns<RunMessageRow>()([
    'id',
    'run_id',
    'task_id',
    'stage_index',
    'stage_id',
    'role',
    'body',
    'mode',
    'status',
    'created_by',
    'created_at',
    'sent_at',
    'delivered_at',
  ] as const),
  task_updates: columns<TaskUpdateRow>()([
    'id',
    'task_id',
    'body',
    'source',
    'run_id',
    'status',
    'folded_into_version',
    'created_by',
    'created_at',
    'folded_at',
  ] as const),
  task_activity: columns<TaskActivityRow>()(['id', 'task_id', 'user_id', 'type', 'data', 'created_at'] as const),
  settings: columns<SettingRow>()(['key', 'value'] as const),
  evidence_sets: columns<EvidenceSetRow>()([
    'id',
    'task_id',
    'run_id',
    'stage_id',
    'round',
    'status',
    'flow',
    'target',
    'video_attachment_id',
    'manifest',
    'summary',
    'started_at',
    'finished_at',
    'created_at',
    'baseline',
    'drift',
  ] as const),
  followups: columns<FollowupRow>()([
    'id',
    'task_id',
    'instruction',
    'status',
    'run_id',
    'created_by',
    'created_at',
    'finished_at',
    'reverify',
  ] as const),
  push_subscriptions: columns<PushSubscriptionRow>()([
    'id',
    'user_id',
    'endpoint',
    'p256dh',
    'auth',
    'created_at',
  ] as const),
  chat_sessions: columns<ChatSessionRow>()([
    'id',
    'project_id',
    'name',
    'model',
    'permission_mode',
    'claude_session_id',
    'status',
    'cost_usd',
    'created_by',
    'created_at',
    'updated_at',
    'effort',
  ] as const),
  chat_messages: columns<ChatMessageRow>()(['id', 'session_id', 'role', 'content', 'created_at', 'injected'] as const),
  chat_queue: columns<ChatQueueRow>()(['id', 'session_id', 'content', 'created_at'] as const),
  plan_sessions: columns<PlanSessionRow>()([
    'id',
    'project_id',
    'name',
    'model',
    'effort',
    'claude_session_id',
    'status',
    'cost_usd',
    'created_by',
    'created_at',
    'updated_at',
    'pid',
    'out_file',
    'out_offset',
    'attempt_started_at',
    'doc_id',
  ] as const),
  plan_messages: columns<PlanMessageRow>()([
    'id',
    'session_id',
    'role',
    'content',
    'questions',
    'ready',
    'injected',
    'created_at',
  ] as const),
  plan_files: columns<PlanFileRow>()(['id', 'session_id', 'name', 'content', 'created_at', 'updated_at'] as const),
  task_drafts: columns<TaskDraftRow>()([
    'id',
    'project_id',
    'status',
    'from_scratch',
    'input',
    'draft',
    'error',
    'cost_usd',
    'created_by',
    'attachment_bucket',
    'created_at',
    'updated_at',
  ] as const),
  workflow_drafts: columns<WorkflowDraftRow>()([
    'id',
    'project_id',
    'status',
    'input',
    'yaml',
    'definition',
    'error',
    'cost_usd',
    'created_by',
    'created_at',
    'updated_at',
  ] as const),
  repo_context: columns<RepoContextRow>()([
    'repo_id',
    'inventory',
    'digest',
    'fingerprint',
    'conventions_hash',
    'synced_at',
    'cost_usd',
    'error',
    'manifest',
    'manifest_hash',
  ] as const),
  code_map: columns<CodeMapRow>()(['repo_id', 'synced_at', 'synced_sha', 'pushed', 'cost_usd', 'error'] as const),
  incidents: columns<IncidentRow>()([
    'id',
    'project_id',
    'task_id',
    'run_id',
    'stage_id',
    'workflow_name',
    'kind',
    'attempt',
    'symptom',
    'fingerprint',
    'resolution',
    'resolved_run_id',
    'resolved_at',
    'reflected',
    'lesson_id',
    'escalated_task_id',
    'created_at',
  ] as const),
  lessons: columns<LessonRow>()([
    'id',
    'project_id',
    'tier',
    'situation',
    'symptom',
    'rule',
    'scope',
    'fingerprint',
    'confidence',
    'times_seen',
    'times_helped',
    'times_failed',
    'times_injected',
    'times_applied',
    'evidence',
    'provenance',
    'status',
    'category',
    'last_used_at',
    'created_at',
    'updated_at',
  ] as const),
  assistant_sessions: columns<AssistantSessionRow>()([
    'id',
    'user_id',
    'claude_session_id',
    'status',
    'cost_usd',
    'created_at',
    'updated_at',
  ] as const),
  assistant_turns: columns<AssistantTurnRow>()(['id', 'session_id', 'role', 'text', 'actions', 'created_at'] as const),
  assistant_corrections: columns<AssistantCorrectionRow>()([
    'id',
    'user_id',
    'session_id',
    'said',
    'friday_did',
    'meant',
    'lesson_id',
    'reflected',
    'created_at',
  ] as const),
  assistant_memories: columns<AssistantMemoryRow>()([
    'id',
    'user_id',
    'kind',
    'text',
    'keywords',
    'importance',
    'confidence',
    'times_used',
    'source',
    'source_id',
    'status',
    'last_used_at',
    'created_at',
    'updated_at',
  ] as const),
  assistant_goals: columns<AssistantGoalRow>()([
    'id',
    'user_id',
    'project_id',
    'task_id',
    'title',
    'status',
    'priority',
    'deadline',
    'next_action',
    'notes',
    'created_at',
    'updated_at',
    'finished_at',
  ] as const),
  skills: columns<SkillRow>()([
    'id',
    'user_id',
    'name',
    'description',
    'keywords',
    'body',
    'version',
    'status',
    'times_used',
    'times_succeeded',
    'times_failed',
    'created_at',
    'updated_at',
  ] as const),
  skill_versions: columns<SkillVersionRow>()([
    'id',
    'skill_id',
    'version',
    'body',
    'reason',
    'source',
    'status',
    'job_id',
    'created_at',
    'decided_at',
  ] as const),
  schema_migrations: columns<SchemaMigrationRow>()(['id', 'applied_at'] as const),
  decisions: columns<DecisionRow>()([
    'id',
    'project_id',
    'task_id',
    'run_id',
    'question_id',
    'stage_id',
    'kind',
    'verdict',
    'answer',
    'reasoning',
    'cost_usd',
    'created_at',
    'decided_at',
    'reopened_at',
  ] as const),
  task_proposals: columns<TaskProposalRow>()([
    'id',
    'project_id',
    'umbrella_id',
    'source_task_id',
    'source_run_id',
    'source_stage_id',
    'source',
    'title',
    'description',
    'depends_on',
    'blocks_me',
    'status',
    'created_task_id',
    'merged_into_task_id',
    'decided_by',
    'decided_via',
    'reason',
    'decision_id',
    'created_at',
    'decided_at',
  ] as const),
  media_jobs: columns<MediaJobRow>()([
    'id',
    'project_id',
    'task_id',
    'run_id',
    'stage_id',
    'scene',
    'kind',
    'provider',
    'model',
    'resolution',
    'params',
    'param_hash',
    'status',
    'vendor_job_id',
    'out_path',
    'attachment_id',
    'estimate_usd',
    'cost_usd',
    'seconds',
    'cached',
    'error',
    'error_code',
    'created_at',
    'finished_at',
  ] as const),
  assistant_jobs: columns<AssistantJobRow>()([
    'id',
    'user_id',
    'session_id',
    'project_id',
    'goal',
    'status',
    'token',
    'claude_session_id',
    'pid',
    'model',
    'attempt',
    'summary',
    'result',
    'skills_used',
    'memories_used',
    'cost_usd',
    'created_at',
    'updated_at',
    'finished_at',
  ] as const),
  tool_executions: columns<ToolExecutionRow>()([
    'id',
    'job_id',
    'tool',
    'risk',
    'decision',
    'reason',
    'input',
    'output',
    'image_path',
    'ok',
    'duration_ms',
    'confirmation_id',
    'created_at',
    'finished_at',
  ] as const),
  tool_confirmations: columns<ToolConfirmationRow>()([
    'id',
    'job_id',
    'tool',
    'input',
    'summary',
    'verdict',
    'decided_by',
    'created_at',
    'decided_at',
  ] as const),
} as const;

export type TableName = keyof typeof TABLES;

/**
 * The row interface behind each table name, so insert() and update() can be
 * typed against the table they were given: `Partial<TableRows['tasks']>` accepts
 * only real columns of `tasks`, which is what stops a column name from ever
 * being able to arrive from request input.
 *
 * `extends Record<TableName, unknown>` is the exhaustiveness check: leaving a
 * table out of this interface is a compile error here, not a surprise at a call
 * site.
 */
export interface TableRows extends Record<TableName, unknown> {
  users: UserRow;
  sessions: SessionRow;
  invites: InviteRow;
  projects: ProjectRow;
  project_members: ProjectMemberRow;
  repos: RepoRow;
  github_connections: GithubConnectionRow;
  labels: LabelRow;
  tasks: TaskRow;
  task_repos: TaskRepoRow;
  task_deps: TaskDepRow;
  task_spec_versions: TaskSpecVersionRow;
  task_labels: TaskLabelRow;
  comments: CommentRow;
  workflows: WorkflowRow;
  runs: RunRow;
  questions: QuestionRow;
  attachments: AttachmentRow;
  docs: DocRow;
  run_interventions: RunInterventionRow;
  run_messages: RunMessageRow;
  task_updates: TaskUpdateRow;
  task_activity: TaskActivityRow;
  settings: SettingRow;
  evidence_sets: EvidenceSetRow;
  followups: FollowupRow;
  push_subscriptions: PushSubscriptionRow;
  chat_sessions: ChatSessionRow;
  chat_messages: ChatMessageRow;
  chat_queue: ChatQueueRow;
  plan_sessions: PlanSessionRow;
  plan_messages: PlanMessageRow;
  plan_files: PlanFileRow;
  task_drafts: TaskDraftRow;
  workflow_drafts: WorkflowDraftRow;
  repo_context: RepoContextRow;
  code_map: CodeMapRow;
  incidents: IncidentRow;
  lessons: LessonRow;
  assistant_sessions: AssistantSessionRow;
  assistant_turns: AssistantTurnRow;
  assistant_corrections: AssistantCorrectionRow;
  assistant_memories: AssistantMemoryRow;
  assistant_goals: AssistantGoalRow;
  skills: SkillRow;
  skill_versions: SkillVersionRow;
  schema_migrations: SchemaMigrationRow;
  decisions: DecisionRow;
  media_jobs: MediaJobRow;
  task_proposals: TaskProposalRow;
  assistant_jobs: AssistantJobRow;
  tool_executions: ToolExecutionRow;
  tool_confirmations: ToolConfirmationRow;
}
