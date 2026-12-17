// The API payload types both halves of Friday share.
//
// The server builds its route responses against these (packages/server/src/routes),
// and the web client re-exports them from packages/web/src/api.ts, so a shape can
// only change in one place. Types only, plus the handful of frozen option lists a
// type is derived from - no runtime logic belongs here.

import type { RunEvent } from './events';

export interface User {
  id: number;
  email: string;
  name: string;
  role: 'owner' | 'admin' | 'member';
  avatar_color: string;
}

export interface Project {
  id: number;
  name: string;
  created_at?: string;
}

export interface DashboardProject {
  id: number;
  name: string;
  counts: Record<string, number>;
  members: User[];
  last_activity: string;
  // Tasks in `review` that carry a pull request URL from one of their runs.
  open_prs: number;
  // Runs currently in flight: status `running` or `waiting`.
  running: number;
  // Runs that failed and whose task has not since reached `done`.
  failed: number;
  // AI drafts still being written (task_drafts rows not yet `ready` or `error`).
  // Distinct from `drafts` on the dashboard payload, which only lists the ones
  // a human can act on.
  drafting: number;
}

export interface WaitingQuestion {
  id: number;
  question: string;
  kind: string;
  options: string[];
  created_at: string;
  // The stage the question is parked on, and what its task works on: the row
  // says a gate the way the task header does ("Review the cut").
  stage_id: string;
  stage_title: string;
  target: WorkflowTarget;
  task_id: number;
  task_number: number;
  task_title: string;
  project_id: number;
  project_name: string;
  project_prefix: string | null;
}

// A draft Friday finished, or could not finish, that nobody has opened yet; running
// ones are not waiting on anyone.
export interface DashboardDraft {
  id: number;
  project_id: number;
  project_name: string;
  project_prefix: string | null;
  status: 'ready' | 'error';
  title: string;
  error: string | null;
  created_at: string;
  updated_at: string;
}

/** A run in flight, on the dashboard's "running now" list. */
export interface DashboardRun {
  id: number;
  task_id: number;
  task_number: number;
  task_title: string;
  project_id: number;
  project_name: string;
  project_prefix: string | null;
  workflow_name: string;
  // The id of the stage the run is on, read out of runs.stages at stage_index;
  // empty when the row's stage array does not reach that far.
  stage_id: string;
  stage_index: number;
  stage_count: number;
  status: 'running' | 'waiting';
  started_at: string;
  cost_usd: number;
}

/** A task sitting in `review`, waiting for a human to merge or send it back. */
export interface DashboardReviewItem {
  task_id: number;
  task_number: number;
  task_title: string;
  project_id: number;
  project_name: string;
  project_prefix: string | null;
  pr_url: string | null;
  // When the task entered review: its latest finished run's finished_at, or
  // failing that the task's own updated_at, or failing that created_at.
  since: string;
}

/** A failed run whose task has not since reached `done`. */
export interface DashboardFailure {
  run_id: number;
  task_id: number;
  task_number: number;
  task_title: string;
  project_id: number;
  project_name: string;
  project_prefix: string | null;
  workflow_name: string;
  // The first line of runs.error, capped at 200 characters; '' when the run
  // recorded no message.
  error: string;
  // True when an incidents row for this run is still unresolved.
  incident_open: boolean;
  finished_at: string | null;
}

/** A task_activity row with the task and project it belongs to folded in. */
export interface DashboardActivity extends Activity {
  task_number: number;
  task_title: string;
  project_id: number;
  project_name: string;
  project_prefix: string | null;
}

/** The dashboard's headline numbers, across every project the person can see. */
export interface DashboardStats {
  running: number;
  waiting: number;
  review: number;
  failed: number;
  done_today: number;
}

/**
 * The cached doctor result, trimmed to what the dashboard banner needs: whether the
 * instance is healthy and, when it is not, only the checks that are failing. Read
 * from the doctor cache, so a dashboard visit never shells out.
 */
export interface DashboardHealth {
  ok: boolean;
  checked_at: string;
  problems: Check[];
}

// A stage a person stopped and has not picked back up (docs/task-chat-plan.md,
// decision 12). Nothing runs for it, and nothing will until they resume, revise
// or skip it - so it waits on them exactly as an open question does.
export interface StoppedStage {
  // One row per run rather than per task: a task spanning several repositories
  // has one run per repository, and each can be stopped on a stage of its own,
  // so the run is what tells two of these cards apart.
  run_id: number;
  task_id: number;
  task_number: number;
  task_title: string;
  project_id: number;
  project_name: string;
  project_prefix: string | null;
  stage_title: string;
}

/**
 * Everything `GET /api/dashboard` returns. Every list is scoped to the projects
 * the caller is a member of (an owner or instance admin sees them all), and each
 * list is capped: running 20, review 20, failed 10, activity 25.
 */
export interface DashboardPayload {
  projects: DashboardProject[];
  waiting: WaitingQuestion[];
  // Stages a person stopped by hand: waiting on them just as a question is.
  stopped_stages: StoppedStage[];
  // AI drafts that are ready to review or failed: decisions with no question to show.
  drafts: DashboardDraft[];
  running: DashboardRun[];
  review: DashboardReviewItem[];
  failed: DashboardFailure[];
  activity: DashboardActivity[];
  stats: DashboardStats;
  // Instance-wide, so instance admins only: absent for a member.
  health?: DashboardHealth;
}

// What part of the product a repository is. A run is told the roles of its
// sibling repositories, and a fan-out across repositories starts them in the
// order their `consumes` edges imply. See docs/product-tasks-plan.md.
// 'video' is Friday's own hidden video workspace (docs/video-plan.md); services/videoRepo.ts
// sets it, a person never chooses it.
export const REPO_ROLES = ['backend', 'web', 'mobile', 'library', 'infra', 'other', 'video'] as const;
export type RepoRole = (typeof REPO_ROLES)[number];

export interface Repo {
  id: number;
  project_id: number;
  name: string;
  path: string;
  default_branch: string;
  has_remote: number;
  // Set on repos included from a connected GitHub account; null on repos added by path.
  full_name: string | null;
  clone_url: string | null;
  source: 'local' | 'github';
  // A reference repo already lives outside the project folder and is never cloned into it.
  is_reference: number;
  last_synced_at: string | null;
  // Null until Friday's sync proposes a role or a person sets one. role_source
  // says which: 'proposed' until a person saves it, 'set' after.
  role: RepoRole | null;
  role_source: 'proposed' | 'set';
  // Ids of the project's other repositories this one calls into.
  consumes: number[];
}
// The branches a repository offers, read from its real refs, and the one it is
// configured to branch tasks from. Behind the base-branch picker in Settings >
// Repositories and the branch switcher in the sidebar's status row.
export interface RepoBranches {
  branches: string[];
  current: string;
}

// What a repository's own working copy is sitting on right now, read live from
// disk - nothing tells Friday when somebody switches a branch in their own
// terminal. This is a different question from `Repo.default_branch`, which is
// where new task branches start from.
export interface RepoHead {
  repo_id: number;
  name: string;
  // Null when the folder is not a clone yet, or when HEAD is detached.
  branch: string | null;
  // Tracked files changed but not committed - the `*` in VS Code's "main*".
  dirty: boolean;
  default_branch: string;
  source: 'local' | 'github';
  has_remote: boolean;
  cloned: boolean;
}
export interface ProjectRepoHeads {
  // Whether the caller may switch these working copies onto another branch;
  // pulling is open to any member, checking out is a project admin's call.
  admin: boolean;
  // The project's default repository first - the one the sidebar row opens on.
  repos: RepoHead[];
}

export interface Label {
  id: number;
  project_id: number;
  name: string;
  color: string;
}

// One repo the connected account can reach, as the picker lists it.
export interface GithubRepoOption {
  full_name: string;
  name: string;
  clone_url: string;
  default_branch: string;
  private: boolean;
  description: string;
  pushed_at: string | null;
  included: boolean;
}

// What the signed-in user's own GitHub account can do with an included repo.
// access is null while they have not connected: unknown, not "no access".
export interface GithubRepoState {
  id: number;
  access: boolean | null;
  cloned: boolean;
  mismatch: boolean;
}

// The per-project, per-user GitHub connection. Two projects can hold two
// different accounts, and each member connects their own before cloning.
// One GitHub account the GitHub CLI holds on this machine. Several can be signed
// in at once, and a project picks which one it acts as.
export interface GhAccount {
  login: string;
  active: boolean;
  scopes: string[];
}

// The machine's whole GitHub roster, as Settings manages it: every account signed
// into the CLI with the projects pushing as it, plus any project pinned to an
// account that has since been signed out.
export interface GhAccountRoster {
  available: boolean;
  accounts: (GhAccount & { projects: { id: number; name: string }[] })[];
  orphaned: { id: number; name: string; login: string }[];
}

// Which account this project's pushes and pull requests go out as. `chosen` is the
// project's pinned account, `effective` is who it actually is right now, and
// `missing` means the pinned one has been logged out of gh since it was chosen.
export interface GithubAccountPanel {
  chosen: string | null;
  missing: boolean;
  available: GhAccount[];
  effective: string | null;
}

export interface GithubPanel {
  configured: boolean;
  connection: { login: string; avatar_url: string | null; connected_at: string } | null;
  project_path: string;
  repos: GithubRepoState[];
  account: GithubAccountPanel;
}

// ---------- picking folders on the machine the server runs on ----------

export interface DirEntry {
  name: string;
  path: string;
  is_repo: boolean;
}
export interface DirListing {
  path: string;
  parent: string | null;
  separator: string;
  entries: DirEntry[];
}
export interface FsRoot {
  label: string;
  path: string;
}

// A git repository found inside a chosen folder, offered as a checklist when a
// project is created.
export interface FoundRepo {
  path: string;
  name: string;
  remote: string | null;
  default_branch: string;
}
export interface FoundRepos {
  path: string;
  is_repo: boolean;
  truncated: boolean;
  repos: FoundRepo[];
}

// How much thinking a task is worth (docs/workflow-simplification-plan.md,
// Phase 3). Proposed by the task draft agent, revised by the plan stage, and
// overridable by a person on the rail at any time; it shifts every stage's rung
// up or down as that stage starts. Named light/standard/deep rather than
// low/medium/high so a task's effort level is never confused with the CLI effort
// a rung runs at.
export const EFFORT_LEVELS = ['light', 'standard', 'deep'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

// Which level's setting put a task on Autopilot: its own switch, its feature's
// (umbrella's) flag, or the project's.
export type AutopilotLevel = 'task' | 'feature' | 'project';

// What the project does when the counter agent cannot decide safely.
export type AutopilotWhenStuck = 'park' | 'decide';
export const AUTOPILOT_WHEN_STUCK: readonly AutopilotWhenStuck[] = ['park', 'decide'];
// A stored value read back as a policy; anything unrecognised is the default.
export function toAutopilotWhenStuck(value: unknown): AutopilotWhenStuck {
  return AUTOPILOT_WHEN_STUCK.find(m => m === value) ?? 'park';
}

export interface Task {
  id: number;
  project_id: number;
  parent_id: number | null;
  title: string;
  description: string;
  status: string;
  priority: string;
  assignee_id: number | null;
  workflow_id: number | null;
  effort_level: EffortLevel;
  // Autopilot (task #122): when driving, every human checkpoint of this task's
  // runs - a human gate, a mid-run agent question, an exhausted check loop - is
  // decided by the counter agent in the person's place, each decision recorded
  // as a Decision row on the task's timeline; the agent parks the run for a
  // person exactly as today when it cannot make a safe call.
  // `autopilot` is this task's OWN setting: true (on), false (off), or null to
  // follow its feature (umbrella) and then its project. `driving` is the
  // resolved answer, and `driving_by` the level that decided it (null when not
  // driving), for the badges.
  autopilot: boolean | null;
  driving?: boolean;
  driving_by?: AutopilotLevel | null;
  repo_ids: number[];
  due_date: string | null;
  position: number;
  label_ids: number[];
  created_by?: number | null;
  created_at: string;
  updated_at: string | null;
  task_number?: number;
  // How many spec versions this task has, 0 for one from before this feature shipped
  // that has never been edited since. The Overview chip only shows once this is > 1.
  spec_version?: number;
}

// What POST /projects/:id/tasks hands back: a Task, created through the form.
// run_ids is present only when the request asked to start it (`start: true`).
export interface CreatedTask extends Task {
  task_number: number;
  spec_version: number;
  run_ids?: number[];
}

// What POST /projects/:id/tasks/batch hands back. umbrella_id is set only when
// the request named an `umbrella` (docs/product-tasks-plan.md, Phase 5a): every
// row in `tasks` was then created as that umbrella's child, rather than as a
// flat sibling the way a batch with no umbrella still works.
export interface TaskBatchResult {
  tasks: CreatedTask[];
  umbrella_id: number | null;
}

// "Add subtask" with dependencies (docs/product-tasks-plan.md, Phase 5a): the
// one field POST /projects/:id/tasks accepts beyond an ordinary task's own -
// ids of sibling tasks, ones that share this new task's own parent_id, it
// waits on. The server resolves and validates each one and writes task_deps
// once the task exists (routes/tasks.ts's addDependsOn); a mismatched parent
// is a 400. Distinct from a whiteboard batch row's own depends_on
// (ProposedTask below), which names an edge by index into the same batch
// rather than by a real task id.
export interface TaskCreateDependsOn {
  depends_on?: number[];
}

// One snapshot of a task's title and description. Newest first, as the history
// drawer lists them; each carries a unified diff of its description against the
// version before it (v1's diff is against nothing, so every line reads as added).
export interface SpecVersion {
  id: number;
  version: number;
  title: string;
  description: string;
  reason: string;
  source: 'create' | 'edit' | 'improve' | 'fold' | 'restore' | 'import';
  created_by: number | null;
  created_by_name: string | null;
  created_at: string;
  diff: string;
  title_changed: boolean;
}

// What "Generate with AI" proposes back to the new-task form; nothing is saved yet.
export interface TaskDraft {
  title: string;
  description: string;
  priority: string;
  workflow_id: number | null;
  repo_ids: number[];
  label_ids: number[];
  // How much thinking the drafter judged the ticket to be worth, and the one
  // line it gave for that judgement, which the form shows beside the chip. A
  // draft written before this existed carries neither, and reads as standard.
  effort_level?: EffortLevel;
  effort_reason?: string;
}

// One press of Generate/Improve with AI. The agent runs detached, so this row - not an
// open request - is what the board watches, and what survives a reload.
export interface AiDraft {
  id: number;
  project_id: number;
  status: 'running' | 'ready' | 'error';
  // Auto mode wrote the whole ticket; manual mode rewrote a form already filled in.
  from_scratch: boolean;
  input: TaskDraft | null;
  draft: TaskDraft | null;
  error: string | null;
  cost_usd: number;
  // The bucket token any pre-upload attachments are held against, so a retry or a
  // Create after a failure reaches the same files instead of orphaning them.
  attachment_bucket: string | null;
  created_at: string;
  updated_at: string;
  // The agent's most recent step, so a tab that just opened is not left blank.
  last_event: RunEvent | null;
}

export interface Finding {
  file: string;
  line: number | null;
  issue: string;
  expected: string;
}

// One round of a stage's check. Mirrors runner.ts's RoundState.
export interface RoundState {
  round: number;
  kind: 'command' | 'judge';
  verdict: 'pass' | 'fail' | 'error' | 'skipped';
  summary: string;
  findings?: Finding[];
  cost_usd?: number;
  started_at: string;
  finished_at: string;
}

// The follow-up work a finished stage recommended as a ticket of its own, in
// the words it wrote for it (task #140). Mirrors runner/state.ts's own copy.
export interface ProposedFollowUp {
  title: string;
  description: string;
}

export interface StageState {
  id: string;
  title: string;
  status: string;
  summary: string;
  session_id: string | null;
  attempts: number;
  model: string;
  // Checked stages only: every round the check went through, in order.
  rounds?: RoundState[];
  // The follow-up ticket this stage's own result proposed - an Investigate
  // report's recommendation, offered on the review card as a task to create
  // (task #140). Null on a stage that proposed none, absent on one written
  // before the field existed.
  proposed_task?: ProposedFollowUp | null;
  // When the stage first started working and when it reached done or failed.
  // Optional: stages written before these existed carry neither, and a stage
  // still pending has no start yet.
  started_at?: string | null;
  finished_at?: string | null;
}

export interface Run {
  id: number;
  run_number: number;
  task_id: number;
  project_id: number;
  // Null for a project-scope run: one that works in a task workspace holding
  // every repository rather than in one repository's worktree.
  repo_id: number | null;
  scope: 'repo' | 'project';
  workspace: string | null;
  workflow_id: number | null;
  workflow_name: string;
  status: string;
  stage_index: number;
  stages: StageState[];
  branch: string;
  worktree: string;
  base_branch: string | null;
  pr_url: string | null;
  cost_usd: number;
  // What this run's media generations cost (media_jobs, docs/video-plan.md,
  // Sub-project 4), beside the agent's cost_usd. Null when the run finished no
  // media job at all; 0 when it did but they were free (a dry run, Local), so
  // the Runs tab can still show the line. Optional for the same reason as
  // ProjectDetail.project.verification: older fixtures need not carry it.
  media_cost_usd?: number | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
  // The exact text sent to the agent to start this run, frozen at creation.
  input: string | null;
  // Characters of static context this run's prompts carried, summed across every stage.
  context_chars: number;
}

// One of the workflow plan stage's inline open questions: the answers the agent
// thinks are plausible, which one it recommends, and (once picked) which one the
// human chose. `selected` is null until answered - the panel preselects
// `recommended`. Distinct from the whiteboard's PlanQuestion below (same shape
// minus `selected`, since a whiteboard turn answers in free-text chat, not a
// stored pick) even though both come off the same FRIDAY_PLAN_QUESTIONS marker.
export interface GatePlanQuestion {
  question: string;
  options: string[];
  recommended: number | null;
  why: string;
  selected: number | null;
}

export interface Question {
  id: number;
  task_id: number;
  run_id: number;
  stage_id: string;
  stage_index: number;
  kind: string;
  question: string;
  options: string[];
  context: string;
  full_text: string | null;
  plan_questions: GatePlanQuestion[] | null;
  answer: string | null;
  // Who answered: a user id for a person, null for Friday itself (an
  // auto-approved plan gate, or the counter agent deciding on Autopilot).
  // Optional only so fixtures written before it was read keep compiling; the
  // server always sends it.
  answered_by?: number | null;
  created_at: string;
  answered_at: string | null;
}

// The kinds of checkpoint the counter agent decides in a person's place on an
// Autopilot task (task #122), and what it may decide. `pending` is the row
// written before the agent is asked, so a restart mid-call finds it and asks
// again; `park` is the agent declining to decide, which leaves the question for
// a person exactly as it stood without Autopilot.
// `merge` is auto-merge's own kind (docs/autopilot-plan.md, Chunk C): a finished
// task's pull request, merged or left in Review, decided by counter_merge.
export const DECISION_KINDS = ['gate', 'question', 'check', 'merge', 'proposal'] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];
export const DECISION_VERDICTS = ['pending', 'approve', 'reject', 'answer', 'guide', 'park', 'merge'] as const;
export type DecisionVerdict = (typeof DECISION_VERDICTS)[number];

export interface Decision {
  id: number;
  task_id: number;
  run_id: number | null;
  // The questions row this decision answered (or left for a person); null once
  // that row is gone.
  question_id: number | null;
  stage_id: string;
  kind: DecisionKind;
  verdict: DecisionVerdict;
  // What was written as the question's answer: the brief a rejection sends
  // back, the answer to an agent's question, the guidance on a failed check.
  // Null for an approval, a park, or a decision still pending.
  answer: string | null;
  reasoning: string;
  cost_usd: number;
  created_at: string;
  decided_at: string | null;
  // Set when a person took the decision back (POST .../decisions/:id/reopen);
  // the question it answered is theirs again. Optional so older fixtures compile.
  reopened_at?: string | null;
  // Whether a person may reopen it now: a settled gate, question or check that
  // has not been reopened already.
  reopenable?: boolean;
  // Whether the run the decision was made on is running right now. The server
  // refuses a reopen then (409), so the row disables the button and says why.
  run_active?: boolean;
}

export interface Comment {
  // 'assistant' is the discussion agent answering a question in the thread;
  // 'friday' is the run log. Both render as Friday, with different weight.
  id: number;
  task_id: number;
  kind: 'user' | 'friday' | 'assistant';
  user_id: number | null;
  // Null rather than absent when the author is Friday itself, or a user row that
  // is gone: the server reads both off a LEFT JOIN.
  user_name?: string | null;
  avatar_color?: string | null;
  body: string;
  created_at: string;
  // Server-side verdict on the author/project-admin rule, so the UI never has to
  // reimplement it. Absent on the row echoed back by a fresh POST.
  can_delete?: boolean;
}

export interface Activity {
  id: number;
  task_id: number;
  user_id: number | null;
  // Null on an entry Friday itself recorded, which has no user row - LEFT JOIN.
  user_name?: string | null;
  type: string;
  data: Record<string, unknown>;
  created_at: string;
}

// An independent, read-only reviewer of a stage's finished work. Mirrors
// workflow-schema.ts's JudgeDef.
export interface JudgeDef {
  model: string;
  prompt: string;
  allowedTools: string[];
  maxTurns: number;
  timeoutMin: number;
}

export const CHECK_EXHAUSTED = ['fail', 'human', 'continue'] as const;
export type CheckExhausted = (typeof CHECK_EXHAUSTED)[number];

// What a stage must pass before it counts as done: a command that must exit
// green, a judge that must pass the work, or both, for up to `rounds` rounds.
// From the second check round on, the worker comes back on this model, at
// this effort, or both. Mirrors workflow-schema.ts's Escalation.
export interface Escalation {
  model?: string;
  effort?: string;
}

export interface CheckDef {
  command?: string;
  judge?: JudgeDef;
  rounds: number;
  onExhausted: CheckExhausted;
  escalate?: Escalation;
  // Opt-in, and only ever the literal true. Set on a check with a `command`:
  // the runner runs that command once against the base branch state of the
  // worktree before the stage's worker takes its first attempt, and every
  // round after the stage fails unless the command's exit status and
  // (whitespace- and digit-normalized) output still match that baseline -
  // "same result", not "green". See docs/workflow-simplification-plan.md,
  // Phase 3.
  baseline?: true;
}

// Where a stage runs. Absent means repo: once per repository, in that
// repository's worktree, exactly as every stage runs today. 'project' runs the
// stage once for the whole task, in a workspace that holds a worktree for
// every repository in the project. See docs/product-tasks-plan.md, Phase 2.
export const STAGE_SCOPES = ['repo', 'project'] as const;
export type StageScope = (typeof STAGE_SCOPES)[number];

// The model ladder. A project holds three rungs, each a model and the effort it
// runs at, and a stage names a rung rather than a model - so moving every
// planning stage onto another model is one Settings change instead of an edit to
// every workflow. See docs/workflow-simplification-plan.md, Phase 3.
export const RUNGS = ['think', 'build', 'mechanical'] as const;
export type RungName = (typeof RUNGS)[number];

// One rung: what to run as, and how hard to think. `effort` is the CLI's
// --effort flag; '' leaves the CLI to its own default.
export interface Rung {
  model: string;
  effort: string;
}

export type ModelLadder = Record<RungName, Rung>;

// What each rung is called and what it is for, in the words Settings shows.
// Declared once here because both halves say it: the server names a rung in the
// errors a bad save answers with, and Project settings, Model ladder heads each
// row with it. "Verifying the change" rather than "verifying in a browser" - a
// verify stage drives a web, mobile or desktop product, or proves the change
// some other way entirely (services/verification.ts).
export const RUNG_MEANING: Record<RungName, { label: string; description: string }> = {
  think: { label: 'Think', description: 'Planning, judging, investigating.' },
  build: { label: 'Build', description: 'Implementing, fixing, verifying the change.' },
  mechanical: { label: 'Mechanical', description: 'Syncing, reflection, one-line changes.' },
};

// Who confirms the hand-off from a stage to the next: nobody ('auto', the stage
// runs straight on), Friday's counter agent ('agent', whatever the task's
// Autopilot switch says), or a person ('human' - or, on an Autopilot task, the
// same counter agent in their place). See docs/architecture.md, "Autopilot".
export const GATES = ['auto', 'agent', 'human'] as const;
export type Gate = (typeof GATES)[number];

export interface StageDef {
  id: string;
  title: string;
  model: string;
  permissionMode: string;
  allowedTools: string[];
  gate: Gate;
  retry: number;
  maxTurns: number;
  timeoutMin: number;
  prompt: string;
  // Opt-in. Absent means the stage runs at the CLI's default effort. Set, it is
  // the effort the stage's first worker attempt runs at; a failed check round's
  // own `check.escalate.effort`, when it names one, still wins on the retry.
  effort?: string;
  // Absent when the stage is done as soon as its agent says so.
  check?: CheckDef;
  // The stage needs the product running: Friday starts it from the worktree, working
  // out how first if it must, and hands the agent FRIDAY_APP_URL.
  app?: true;
  // Absent means repo: see STAGE_SCOPES above. 'auto' defers the choice to the
  // project's repository count; the server resolves it to 'project' or drops
  // it once, as the run's own copy of the workflow definition is written, so
  // a client only ever sees a plain 'project' or absent on a run in progress.
  scope?: StageScope | 'auto';
  // Opt-in. The rung of the project's model ladder this stage runs on, instead
  // of naming a model outright. When it is set the runner fills the model and
  // the effort from the project's ladder as the stage starts; the stage's own
  // `effort`, when it has one, still wins over the rung's, and a failed check
  // round's `check.escalate` still wins over both on the retry. `model` stays
  // populated with the schema's default so anything reading a definition
  // without knowing about rungs keeps working. Mirrors workflow-schema.ts's
  // StageDef.rung - see docs/workflow-simplification-plan.md, Phase 3.
  rung?: RungName;
  // Opt-in. Absent means the stage's categories are derived from its id and
  // title (services/learning/categories.ts's stageCategories) - see
  // docs/memory-categories-plan.md, Phase 2.
  memory?: { categories: LessonCategory[] };
  // Opt-in. Absent means false: the stage's first attempt resumes the
  // immediately preceding stage's session instead of starting cold, when
  // that stage finished done with a session on the same model. Mirrors
  // workflow-schema.ts's StageDef.continueSession - see
  // docs/workflow-speed-plan.md, Phase 3.
  continueSession?: true;
}

// What a workflow's runs work on: a code change in the project's product
// repositories, or a video rendered in the project's hidden video workspace
// (docs/video-plan.md, Sub-project 2). Absent on a definition means 'code'.
export const WORKFLOW_TARGETS = ['code', 'video'] as const;
export type WorkflowTarget = (typeof WORKFLOW_TARGETS)[number];

export interface WorkflowDef {
  name: string;
  description: string;
  // Absent means 'code'; only 'video' is ever written, so a code workflow's
  // YAML round-trips without the key. Mirrors workflow-schema.ts.
  target?: WorkflowTarget;
  stages: StageDef[];
  // `sync` is opt-out: absent (and anything but false) means the runner merges
  // the base branch into the task branch after the last stage and before the
  // pull request, and only starts an agent when that merge conflicts or breaks
  // the check - see docs/workflow-simplification-plan.md, Phase 1a. A read-only
  // workflow that never opens a pull request sets it false. The schema in
  // workflow-schema.ts always fills it in, so a stored definition carries it.
  finalize: { commit: boolean; pr: 'auto' | 'skip'; sync?: boolean };
  // `focus`, when present, steers the reflection agent toward these categories -
  // see docs/memory-categories-plan.md, Phase 2.
  reflection: { model: string; focus?: LessonCategory[] } | false;
}

// A workflow an agent is drafting from a description. Mirrors services/workflowDraft.ts.
export const WORKFLOW_HINTS = ['plan approval', 'read-only', 'verify in browser', 'no pull request'] as const;
export type WorkflowHint = (typeof WORKFLOW_HINTS)[number];
export interface WorkflowDraft {
  id: number;
  project_id: number;
  status: 'running' | 'ready' | 'error';
  input: { description: string; hints: WorkflowHint[]; previous_yaml: string | null; notes: string | null } | null;
  yaml: string | null;
  definition: WorkflowDef | null;
  error: string | null;
  cost_usd: number;
  created_at: string;
  updated_at: string;
  last_event: RunEvent | null;
}

export interface StageTemplate {
  workflow: string;
  stage: StageDef;
}

// The live view's note: which flow and step the latest frame is from.
export interface LiveFrameNote {
  flow: string;
  step: string;
  at: string;
  ext: 'jpg' | 'png';
}

// What a repository already carries for Claude Code, as "Refresh repo memory" found it.
export interface RepoNamed {
  name: string;
  description: string;
  path: string;
}
export interface RepoInventory {
  conventions: { path: string; bytes: number }[];
  nested_claude_md: number;
  skills: RepoNamed[];
  commands: RepoNamed[];
  agents: (RepoNamed & { model: string | null; tools: string | null })[];
  hooks: { event: string; matcher: string | null; commands: number }[];
  hook_scripts: string[];
  permissions: { allow: number; deny: number };
  model: string | null;
  mcp_servers: string[];
}
export interface RepoContextStatus {
  repo_id: number;
  name: string;
  synced_at: string | null;
  stale: boolean;
  error: string | null;
  cost_usd: number;
  inventory: RepoInventory | null;
  // synced_at once an interface manifest exists for this repository, else null.
  // See docs/product-tasks-plan.md, Phase 1c.
  manifest_at: string | null;
}
export interface ProjectContext {
  running: boolean;
  repos: RepoContextStatus[];
}
// The code map (docs/code-map-plan.md): the docs/map/ folder a repository
// keeps about itself, refreshed by the PR that changes the code and caught up
// on the base branch after a merge. `present`, `areas` and `stale` are read
// live from the repository; the rest is the last sync's record.
export interface CodeMapStatus {
  repo_id: number;
  name: string;
  present: boolean;
  areas: number;
  stale: number;
  // Tracked source files no area covers, read live like `stale`; where drift
  // hides, since a change there makes nothing stale (docs/code-map-plan.md,
  // round two).
  uncovered: number;
  synced_at: string | null;
  synced_sha: string | null;
  pushed: boolean;
  error: string | null;
  cost_usd: number;
}
export interface ProjectCodeMap {
  running: boolean;
  repos: CodeMapStatus[];
}

// An MCP server a project's agents may use: where it comes from, whether it is
// signed in, and what the project decided about it.
export interface McpServerStatus {
  name: string;
  source: string;
  transport: string;
  status: 'connected' | 'needs_auth' | 'failed' | 'unknown';
  enabled: boolean;
  write: boolean;
  tools: { total: number; read: number; discovered_at: string } | null;
  discovering: boolean;
}

// "Preview prompt" on a stage: what its agent would receive around one of the
// project's tasks, and the tasks the preview can be switched to.
export interface PromptPreview {
  prompt: string;
  task: { id: number; title: string } | null;
  tasks: { id: number; title: string }[];
}
// "Write with AI" on a stage: the instructions the designer wrote from a note.
export interface StageWrite {
  prompt: string;
  cost_usd: number;
}

export interface Workflow {
  id: number;
  project_id: number;
  name: string;
  description: string;
  source: 'builtin' | 'custom' | 'marketplace';
  updated_at: string;
  definition: WorkflowDef | null;
  // Tasks set to run on it; only the list endpoint carries it.
  tasks?: number;
}

export interface MarketplaceEntry {
  id: string;
  name: string;
  description: string;
  author: string;
  tags: string[];
  version: string;
  file: string;
}

export interface MemoryFile {
  name: string;
  content: string;
  updated_at: string | null;
}
export type MemoryTiers = Record<string, MemoryFile[]>;
export interface OptimizeResult {
  files: MemoryFile[];
  before: number;
  after: number;
  cost_usd: number;
}

// What a document is for. A reference is read on demand through @doc:<slug>; a
// plan is a document the Docs tab can break down into an umbrella and its
// tickets in one action (docs/workflow-simplification-plan.md, Phase 4).
// A brand document is one file of the project's brand kit, with a `part` saying
// which (docs/video-plan.md, Sub-project 1).
export const DOC_KINDS = ['reference', 'plan', 'brand'] as const;
export type DocKind = (typeof DOC_KINDS)[number];

// The parts a brand kit is made of. A project has at most one `notes` document,
// which holds the kit's tokens (colours, typography, voice) as text.
export const BRAND_PARTS = [
  'notes',
  'logo',
  'wordmark',
  'font',
  'guideline',
  'footage',
  'still',
  'voice',
  'music',
  'other',
] as const;
export type BrandPart = (typeof BRAND_PARTS)[number];

// Where a plan document stands, derived on every read rather than stored, so it
// can never go stale against the tasks it made:
//   not_broken_down - no umbrella yet, and no breakdown running;
//   breaking_down   - a plan session started from this document is running;
//   converted       - the umbrella exists and its children are still in flight;
//   done            - the umbrella's derived status is done;
//   changed         - the document was edited after the umbrella was created,
//                     so there may be work in it nobody has tickets for yet.
export type DocPlanState = 'not_broken_down' | 'breaking_down' | 'converted' | 'done' | 'changed';

// The umbrella a plan document was converted into, with the child counts the row
// shows ("5 tasks, 2 done") so the client does not have to load the board to
// render one line.
export interface DocUmbrella {
  id: number;
  task_number: number;
  title: string;
  status: string;
  children_total: number;
  children_done: number;
}

// A project document: a file (or a markdown note) people reference from text as
// @doc:<slug>, which hands it to the agent as a real file to read. `editable`
// means text-typed, so it can be edited in place rather than replaced whole.
export interface Doc {
  id: number;
  project_id: number;
  slug: string;
  title: string;
  description: string;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  attachment_id: number | null;
  filename: string;
  media_type: string;
  bytes: number;
  editable: boolean;
  kind: DocKind;
  // Null on reference and plan documents, never null on a brand document.
  part: BrandPart | null;
  umbrella_task_id: number | null;
  // Derived, never stored. A reference document always reads as not_broken_down
  // with no umbrella and no session, so the client renders both kinds from the
  // same row.
  plan_state: DocPlanState;
  umbrella: DocUmbrella | null;
  breaking_session_id: number | null;
}
export interface DocDetail extends Doc {
  content?: string;
}

// The closed vocabulary every lesson (and, from Phase 2 on, every stage) is
// classified into. See docs/memory-categories-plan.md, "The vocabulary".
// Declared once here so the server, the web, the prompts, and the YAML all
// agree on the same set of names.
export const LESSON_CATEGORIES = [
  'testing',
  'verification',
  'git',
  'tooling',
  'architecture',
  'data',
  'ui',
  'process',
  'domain',
  'general',
] as const;
export type LessonCategory = (typeof LESSON_CATEGORIES)[number];

export const LESSON_CATEGORY_MEANING: Record<LessonCategory, string> = {
  testing: 'tests, fixtures, mocks, flakiness, coverage',
  verification: 'running the product, evidence, browser and device flows, screenshots',
  git: 'branches, merges, conflicts, lockfiles, pull requests',
  tooling: 'build, lint, typecheck, CLI, environment, paths, packaging',
  architecture: 'where code goes, module boundaries, patterns to mirror',
  data: 'schema, migrations, rows, JSON columns, queries',
  ui: 'layout, components, copy, accessibility, pixel details',
  process: 'how to work: scope, planning, questions, docs, review habits',
  domain: 'product and business rules',
  general: 'nothing above fits',
};

// A lesson the failure learning loop holds: when `situation` applies, follow `rule`.
export interface Lesson {
  id: number;
  project_id: number | null;
  tier: 'project' | 'system' | 'global' | 'assistant';
  situation: string;
  symptom: string;
  rule: string;
  scope: { stage_ids?: string[]; workflow?: string | null; keywords?: string[]; files?: string[]; user_id?: number };
  fingerprint: string | null;
  category: LessonCategory;
  confidence: number;
  times_seen: number;
  times_helped: number;
  times_failed: number;
  // How often this lesson was injected into a stage prompt, and how often a stage
  // result named it among the ones it actually followed.
  times_injected: number;
  times_applied: number;
  evidence: number[];
  provenance: 'post-mortem' | 'reflection' | 'human';
  status: 'active' | 'retired';
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Incident {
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
  reflected: number;
  lesson_id: number | null;
  escalated_task_id: number | null;
  created_at: string;
  task_title: string;
  task_number: number | null;
  escalated_task_number: number | null;
}

export interface LearningStats {
  lessons: number;
  active: number;
  incidents: number;
  open_incidents: number;
  helped: number;
  // Active, non-assistant-tier lessons visible to this project, grouped by
  // category - see docs/memory-categories-plan.md, Phase 4.
  by_category: Record<string, number>;
}
export interface LearningData {
  project_prefix: string | null;
  lessons: Lesson[];
  about_you?: Lesson[];
  incidents: Incident[];
  stats: LearningStats;
}

// One thing the assistant did (or failed to do) on a turn.
export interface AssistantAction {
  type: string;
  ok: boolean;
  label: string;
  detail?: string;
  task_id?: number;
  project_id?: number;
  // The draft a create_task started, so the assistant can tell the ticket it was
  // asked for finishing from anybody else's (step 6.2). Only create_task has one.
  draft_id?: number;
  // The operator job an operate action started.
  job_id?: number;
}
// close_draft and confirm_draft press the open New Task dialog's own Close and
// Create, so a ticket still being drafted is binned or filed exactly as by hand.
// scroll names its region in `label`, like a click names its button.
export interface AssistantUiAction {
  type: 'navigate' | 'open_task' | 'toast' | 'click' | 'close_draft' | 'confirm_draft' | 'scroll';
  path?: string;
  project_id?: number;
  task_id?: number;
  draft_id?: number;
  text?: string;
  label?: string;
  direction?: 'down' | 'up' | 'top' | 'bottom';
  amount?: 'page' | 'bit';
  // A click whose label was never read from the screen it will land on: a
  // navigate or open_task earlier in the same action list is taking them there
  // first (step 6.3). The browser waits longer than usual for it to appear,
  // since the page it belongs to is still loading rather than merely a menu
  // one click away.
  deferred?: boolean;
}
export interface AssistantTurn {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  actions: AssistantAction[];
  created_at: string;
}
export interface AssistantTurnResult {
  session_id: number;
  turn_id: number;
  say: string;
  actions: AssistantAction[];
  ui: AssistantUiAction[];
  done: boolean;
  cost_usd: number;
  // Friday wants to look at the screen: nothing was said or done, and the same
  // turn goes out again with a screenshot attached.
  needs_screen?: boolean;
  // The operator job this turn handed the goal to, when it did.
  job_id?: number;
}

export type JobStatus = 'running' | 'waiting' | 'done' | 'failed' | 'needs_person' | 'stopped';
export type ToolRisk = 'low' | 'medium' | 'high';
export type ToolDecision = 'allow' | 'confirm' | 'refused';

export interface AssistantJob {
  id: number;
  user_id: number;
  session_id: number | null;
  project_id: number | null;
  goal: string;
  status: JobStatus;
  model: string;
  attempt: number;
  summary: string;
  cost_usd: number;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface ToolExecution {
  id: number;
  job_id: number;
  tool: string;
  risk: ToolRisk;
  decision: ToolDecision;
  reason: string;
  input: Record<string, unknown>;
  output: string;
  image_path: string | null;
  ok: boolean | null;
  duration_ms: number | null;
  confirmation_id: number | null;
  created_at: string;
  finished_at: string | null;
}

export interface ToolConfirmation {
  id: number;
  job_id: number;
  tool: string;
  input: Record<string, unknown>;
  summary: string;
  verdict: 'pending' | 'allowed' | 'denied' | 'used';
  decided_by: number | null;
  created_at: string;
  decided_at: string | null;
}

// What an operator job reports when it finishes, parsed from its FRIDAY_JOB_RESULT marker.
export interface JobResult {
  status: 'done' | 'failed' | 'needs_person';
  summary: string;
  verified: string[];
  assumed: string[];
  learned: string[];
}

export interface AssistantJobDetail {
  job: AssistantJob;
  executions: ToolExecution[];
  confirmations: ToolConfirmation[];
  result: JobResult | null;
}

export interface ModelEntry {
  value: string;
  label: string;
}

// Friday's built-in agents: every AI call that is not a workflow stage, a chat,
// or a whiteboard session (those three choose their model where they are set
// up). Each runs as the model an admin chose in Settings > Built-in agents, or
// its default. The key is what the choice is stored under, so it never changes.
export type BuiltinAgentKey =
  | 'assistant_talk'
  | 'assistant_query'
  | 'habits'
  | 'task_draft'
  | 'discussion'
  | 'fold'
  | 'workflow_designer'
  | 'stage_writer'
  | 'memory_entry'
  | 'memory_optimizer'
  | 'repo_digest'
  | 'repo_roles'
  | 'repo_manifest'
  | 'code_map'
  | 'verification_discovery'
  | 'merge_all'
  | 'mcp_discovery'
  | 'postmortem'
  | 'counter_gate'
  | 'counter_merge'
  | 'handoff'
  | 'counter_proposals'
  | 'assistant_operate'
  | 'assistant_operate_deep'
  | 'memory_former'
  | 'skill_learner';

export interface AgentChoice {
  // A CLI alias like sonnet or a full model id; the one place that also goes
  // to the Messages API (the voice assistant's fast path) maps an alias to
  // the id it names.
  model: string;
  // The CLI's --effort flag; '' leaves the CLI to its own default.
  effort: string;
}

export interface BuiltinAgent {
  key: BuiltinAgentKey;
  label: string;
  description: string;
  defaults: AgentChoice;
  choice: AgentChoice;
}

// What a machine check unlocks, so the Health page can head rows by outcome
// ("Run tasks", "Push and open pull requests") rather than by tool name.
export type CheckGroup = 'agents' | 'github' | 'verification' | 'tools';

export interface Check {
  id: string;
  label: string;
  group: CheckGroup;
  required: boolean;
  ok: boolean;
  detail: string;
  hint: string;
  // The setup step that would fix a failing row, when there is one the page can
  // run; absent for rows with no button (Node, Android) or with their own form.
  fix?: SetupStepId;
  // A second, independent action the row can offer alongside `fix`: sign-in
  // state and update-availability are unrelated facts, so this is its own
  // field rather than overloading `fix` with two meanings.
  update?: SetupStepId;
}

// The doctor's cached result: the same checks, plus when they were last run, so a
// page visit can show "checked 4m ago" instead of pretending the result is live.
export interface DoctorReport {
  ok: boolean;
  checks: Check[];
  checked_at: string;
}

// ---------- machine setup ----------
//
// The actions the Health page can take on this machine: install a tool, or sign
// one in through its own device flow. Each runs as one job at a time in
// services/setup, and the page polls the job while it runs.

export type SetupStepId =
  | 'install-git'
  | 'install-claude'
  | 'install-gh'
  | 'install-browser'
  | 'video_render'
  | 'sign-in-claude'
  | 'sign-in-github'
  | 'update-claude';

// Whether a step can run silently on this platform. When it cannot, `reason`
// says why in plain words and `terminal` is the command for the person to run
// themselves (empty when there is not even one of those). Friday never opens a
// console window of its own: a step it can run streams into a panel on the page,
// and a step it cannot is handed over as text.
export interface SetupStepInfo {
  id: SetupStepId;
  available: boolean;
  reason: string;
  terminal: string;
}

export type SetupJobStatus = 'running' | 'done' | 'failed';

// What a sign-in step parsed off the CLI's output: where the person goes, the
// one-time code to type there (GitHub), and whether the CLI is waiting for a
// code to be pasted back (Claude).
export interface SetupJobPrompt {
  url: string;
  code: string;
  wants_input: boolean;
}

export interface SetupJob {
  id: string;
  step: SetupStepId;
  status: SetupJobStatus;
  // The last lines of output, oldest first, capped by the server.
  lines: string[];
  prompt: SetupJobPrompt | null;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
}

export interface GitIdentity {
  name: string;
  email: string;
}

export interface SetupOverview {
  platform: 'win32' | 'darwin' | 'linux';
  steps: SetupStepInfo[];
  // The job running right now, if any; the page resumes watching it on a reload.
  active: SetupJob | null;
  git_identity: GitIdentity;
}

// Claude spend this instance has recorded, as reported by the claude CLI on every turn.
export interface UsageBucket {
  cost_usd: number;
  runs: number;
  chats: number;
}

// How full the subscription buckets of this machine's claude login are, from Anthropic.
// buckets is empty when there is nothing to measure against; unavailable then says why.
export interface LimitBucket {
  id: string;
  label: string;
  percent: number;
  resets_at: string | null;
}
export interface PlanLimits {
  plan: string | null;
  buckets: LimitBucket[];
  unavailable: string | null;
}

export interface ClaudeUsage {
  since: string;
  active_runs: number;
  today: UsageBucket;
  total: UsageBucket;
  plan_limits: PlanLimits;
}

// One project's recorded spend for the Usage tab's per-project table, across the same
// windows as ProjectUsage.since_7d/since_30d plus today (local midnight) and all time.
// Every project the instance has appears here, even one that has never spent anything.
export interface ProjectUsageRow {
  project_id: number;
  project_name: string;
  today_usd: number;
  week_usd: number;
  month_usd: number;
  total_usd: number;
  runs_total: number;
}

export interface ProjectUsage {
  since_7d: string;
  since_30d: string;
  projects: ProjectUsageRow[];
}

export interface ChatSession {
  id: number;
  project_id: number;
  name: string;
  model: string;
  permission_mode: string;
  effort: string;
  status: 'idle' | 'running' | 'error';
  cost_usd: number;
  created_at: string;
  updated_at: string;
}

export interface ChatMessage {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
  // 1 when this user message was written straight into an already-running turn
  // instead of starting its own - the two user bubbles that can follow are honest,
  // and this is what badges the injected one as what it is. Chat-only; absent on
  // a PlanMessage, which has no equivalent.
  injected?: number;
}

// A message sent while a turn was still running: it waits its turn instead of
// blocking the compose box, and only joins `messages` once its turn starts.
export interface QueuedChatMessage {
  id: number;
  content: string;
  created_at: string;
}

export interface ChatSessionDetail {
  session: ChatSession;
  messages: ChatMessage[];
  queued: QueuedChatMessage[];
}

export interface PlanSession {
  id: number;
  project_id: number;
  name: string;
  model: string;
  effort: string;
  status: 'idle' | 'running' | 'error';
  // Whether a message sent right now would reach the running turn instead of being
  // refused - only ever true while status is 'running'. False for a turn reattached
  // after a restart, or a breakdown turn, neither of which can be steered.
  live: boolean;
  cost_usd: number;
  created_at: string;
  updated_at: string;
}

// One question a plan reply asked, with the answers the agent thinks are plausible.
// The panel offers them as options (plus a free-text field); empty means that reply
// is answered by typing alone.
export interface PlanQuestion {
  question: string;
  options: string[];
  recommended: number | null;
  why: string;
}

// ready: the agent declared the plan solid enough to break down into tasks.
// injected: sent while its turn was already running, and folded into that live turn
// instead of starting one of its own.
export interface PlanMessage extends Omit<ChatMessage, 'injected'> {
  questions: PlanQuestion[];
  ready: boolean;
  injected: boolean;
}

// A named markdown document a blueprint session maintains across turns - the
// reviewable plan itself, not the discussion that produced it.
export interface PlanFile {
  id: number;
  name: string;
  content: string;
  updated_at: string;
}

export interface PlanSessionDetail {
  session: PlanSession;
  messages: PlanMessage[];
  files: PlanFile[];
}

// What "Break down into tasks" proposes back to the review list; nothing is saved yet.
// One ticket a breakdown proposes. repo_id is part of the proposal because a plan
// usually spans several repos and a run works in exactly one; the review table is
// where that assignment gets checked before anything is created.
export interface ProposedTask {
  title: string;
  description: string;
  priority: string;
  repo_id: number | null;
  workflow_id: number | null;
  // Task #79: the files this ticket will change, and which earlier tickets in this
  // same proposal (0-based indices into the list the breakdown returned) it waits
  // on - so tickets that cannot avoid overlapping still run one after another
  // instead of conflicting. See BreakdownModal below.
  touches: string[];
  depends_on: number[];
  // The subset of depends_on above that came from the overlap heuristic rather
  // than the model - forwarded on create so the server can record why each
  // task_deps edge exists (see routes/tasks.ts POST .../tasks/batch).
  overlap_depends_on: number[];
  // docs/workflow-simplification-plan.md, Phase 4: how much thinking this
  // ticket is worth, and the one line the breakdown gave for it - the third
  // source of a task's effort level, after the draft agent and the plan
  // stage. Parsed with the same defaulting as everything else the model
  // returns: absent or junk reads as standard with an empty reason.
  effort_level: EffortLevel;
  effort_reason: string;
}
export interface BreakdownResult {
  tasks: ProposedTask[];
  cost_usd: number;
}

// What POST /projects/:projectId/docs/:docId/breakdown hands back: the same
// proposal the whiteboard returns, plus the plan session it made silently, so
// the client can follow that session's live events while the turn runs.
export interface DocBreakdownResult extends BreakdownResult {
  session_id: number;
}

// One task_deps row's task side, as either a "waits for" or a "blocks" entry.
export interface TaskDep {
  id: number;
  task_number?: number;
  title: string;
  status?: string;
}

export interface BoardRun {
  id: number;
  task_id: number;
  workflow_name: string;
  status: string;
  stages: StageState[];
  stage_index: number;
  cost_usd: number;
  started_at: string;
  last_line: string;
  // Both null for a project-scope run; the strip says "project" in their place.
  repo_id: number | null;
  repo_name: string | null;
  scope: 'repo' | 'project';
  // A lead (`scope === 'project'`) parked at a repository block, or at a
  // project-scope stage's retarget round: no agent is actually running for
  // it right now, even though `status` still reads 'running' until the block
  // or the retarget settles. See services/runner/state.ts's isParkedLead,
  // which routes/tasks.ts's board payload computes this from. The web strip
  // reads this to show "Waiting for the repositories" instead of a stage and
  // model that would otherwise look like an agent is at work, and the
  // board's running badge excludes a parked lead from its count.
  parked: boolean;
}

// A question the board still needs a person for. Only ever one whose own run is
// still active: a run canceled at its gate leaves the row unanswered for good,
// and the server refuses an answer to it, so the board never offers one.
export interface BoardQuestion {
  id: number;
  task_id: number;
  // The run that asked. A task running across two repositories has one run and
  // one gate per repository, so a strip pairs with its own run's question rather
  // than with whatever the task has open (task #120).
  run_id: number;
  question: string;
  options: string[];
  context: string;
  kind: string;
  stage_id: string;
  created_at: string;
  // True while the counter agent is deciding this question on Autopilot (a
  // decisions row still pending, task #122): it is Friday's for now, not the
  // person's, so the run strip says so instead of summoning them, and the
  // board's "needs an answer" badge and alert dot leave it out. False again
  // the moment the agent parks it, which is when it does need a person.
  deciding: boolean;
}

export interface LastRun {
  id: number;
  task_id: number;
  status: string;
  pr_url: string | null;
  diff_stat: string | null;
  error: string | null;
  finished_at: string | null;
}

export interface BulkMergeItem {
  task_id: number;
  title: string;
  status: 'pending' | 'merging' | 'resolving' | 'merged' | 'failed';
  error: string | null;
  // The task's repositories, in the order their PRs merge (docs/product-tasks-plan.md,
  // Phase 4c) - present once there is more than one, so there is an order worth
  // stating; absent (an older payload shape, or a single-repository task) means
  // there is nothing to show.
  repos?: string[];
}

export interface BulkMergeJob {
  status: 'running' | 'done';
  items: BulkMergeItem[];
  started_at: string;
  finished_at: string | null;
}

// The repositories of a product task, as the run console's grouped card
// shows them under the task's lead run (docs/product-tasks-plan.md). One row
// per repository the scope stage named, from the moment it is named, plus one
// per repository it left out - so a person can see at a glance which
// repositories are being worked on, which wait on a sibling, which are done,
// and which need no change at all.
//
//   running / waiting  a child run is at work (or at a gate); `run_id` pairs
//                      the row with its own entry in BoardData.activeRuns
//   queued             named by the scope stage but no run yet: held back by
//                      a `consumes` edge to a sibling (`waiting_on` names it)
//                      or simply not started yet
//   done / failed / canceled
//                      the repository's latest child run settled so
//   skipped            a repository of the project the scope stage did not
//                      name (only once the task's repositories are decided)
export type BoardLeadRepoState = 'running' | 'waiting' | 'queued' | 'done' | 'failed' | 'canceled' | 'skipped';

export interface BoardLeadRepo {
  repo_id: number;
  repo_name: string;
  state: BoardLeadRepoState;
  // The repository's latest child run, when one exists.
  run_id: number | null;
  pr_url: string | null;
  // Queued only: the repositories this one waits on, by name, that have not
  // finished the block yet. Empty for a repository that could start now.
  waiting_on: string[];
}

export interface BoardLead {
  // The lead run itself, one of BoardData.activeRuns with scope 'project'.
  run_id: number;
  task_id: number;
  // In start order: the repositories that can start first, then those held
  // back by a `consumes` edge, then the skipped ones. Empty while the scope
  // stage has not decided yet.
  repos: BoardLeadRepo[];
}

export interface BoardData {
  tasks: Task[];
  drafts: AiDraft[];
  activeRuns: BoardRun[];
  questions: BoardQuestion[];
  lastRunByTask: Record<string, LastRun>;
  prsByTask: Record<string, string[]>;
  subtaskCounts: Record<string, { total: number; done: number }>;
  commentCounts: Record<string, number>;
  // How many of a task's updates have not been folded into its spec yet - the
  // Review row's nudge, never a gate on approving.
  openUpdateCounts: Record<string, number>;
  // The Review column's "Merge All" run, if one is going or just finished.
  mergeAllJob: BulkMergeJob | null;
  // Task #79: unfinished blockers per task, from tasks.task_deps - why a Ready
  // card the scheduler has not started yet is not starting.
  depsByTask: Record<string, TaskDep[]>;
  // docs/autopilot-plan.md, Chunk D: why the scheduler is not starting a Ready task
  // of a feature whose Autopilot turn or hour cap is used up, keyed by task id.
  budgetHeldByTask?: Record<string, string>;
  // docs/workflow-simplification-plan.md, Phase 4: which plan document made
  // which umbrella, keyed by the umbrella's task id - so the board can offer
  // Next wave on a finished umbrella without a second fetch. Only umbrellas
  // that came from a plan document appear here.
  planDocByTask: Record<string, number>;
  // One entry per active lead run: the grouped run-console card's rows. A
  // task without a lead (a single-repository run) has no entry here.
  leads: BoardLead[];
  // docs/autopilot-plan.md, Chunk E: proposed tasks still waiting on a person
  // across the project, for the toolbar badge. Optional so fixtures written
  // before it existed keep compiling; the server always sends it.
  pendingProposals?: number;
  // docs/autopilot-plan.md, Chunk G2: the tasks Autopilot parked or held that
  // wait for a person, for the toolbar's "N need you" and each card's one line.
  needYou?: NeedYou;
}

// What POST .../fold-updates hands back before anything is saved: the spec as it
// stands, and the agent's rewrite with the selected updates folded in.
export interface FoldProposal {
  current_description: string;
  proposed_description: string;
  update_ids: number[];
  next_version: number;
}

export interface Followup {
  id: number;
  task_id: number;
  instruction: string;
  status: 'pending' | 'applying' | 'applied' | 'failed';
  run_id: number | null;
  user_name?: string | null;
  created_at: string;
  finished_at: string | null;
}

// A change asked for after the spec was written. Open ones reach the next run
// prompt; folded ones are already written into the description.
export interface TaskUpdate {
  id: number;
  task_id: number;
  body: string;
  source: 'manual' | 'run_message' | 'intervention' | 'followup';
  run_id: number | null;
  status: 'open' | 'folded';
  folded_into_version: number | null;
  created_by: number | null;
  user_name?: string | null;
  created_at: string;
  folded_at: string | null;
}

// Two recordings of a flow side by side. Mirrors services/evidenceCompare.ts.
export interface ComparedStep {
  name: string;
  before: EvidenceStep | null;
  after: EvidenceStep | null;
  changed: boolean | null;
  diff: number | null;
  // Whether the scene's audio differs; null or absent when unknown.
  audio_changed?: boolean | null;
}
export interface EvidenceComparison {
  before: EvidenceSet;
  after: EvidenceSet;
  steps: ComparedStep[];
  // Whether the whole mixed track differs; null or absent when unknown.
  audio_changed?: boolean | null;
}

// Mirrors services/verification.ts: how to start the product from a task's
// worktree so a stage can drive it. {port} and {scratch} in env values are
// filled by Friday per run.
export interface WebVerification {
  kind: 'web';
  start: string;
  build: string | null;
  ready: string;
  env: Record<string, string>;
  login: { user: string; password: string } | null;
  timeoutSec: number;
}
export interface AndroidVerification {
  kind: 'android';
  avd: string;
  build: string | null;
  apk: string | null;
  appId: string;
  wipe: boolean;
  login: { user: string; password: string } | null;
  timeoutSec: number;
}
// A Chromium-based desktop app (Electron and the like): {cdpPort} in the start
// command is the debugging port Friday picks per run and the stage attaches to.
export interface DesktopVerification {
  kind: 'desktop';
  start: string;
  build: string | null;
  env: Record<string, string>;
  login: { user: string; password: string } | null;
  timeoutSec: number;
}
// Nothing for Friday to start: the stage runs anyway and works out how to
// exercise the change itself.
export interface OtherVerification {
  kind: 'other';
  build: string | null;
  login: { user: string; password: string } | null;
  timeoutSec: number;
}
export type VerificationSettings = WebVerification | AndroidVerification | DesktopVerification | OtherVerification;

// How a project's pull requests land on GitHub; squash is the default.
export type MergeMethod = 'squash' | 'merge' | 'rebase';
export const MERGE_METHODS: readonly MergeMethod[] = ['squash', 'merge', 'rebase'];
// A stored value read back as a method; anything unrecognised is the default.
export function toMergeMethod(value: unknown): MergeMethod {
  return MERGE_METHODS.find(m => m === value) ?? 'squash';
}

export interface ProjectDetail {
  project: {
    id: number;
    name: string;
    role: 'admin' | 'member';
    auto_run: boolean;
    max_concurrent: number;
    max_run_cost: number;
    auto_approve_plans: boolean;
    path: string;
    prefix: string | null;
    // The repo a new task starts on, and the GitHub account the project pushes as.
    default_repo_id: number | null;
    github_account: string | null;
    // The workflow a new task starts on when nobody picks one. Optional: older
    // fixtures need not carry it.
    default_workflow_id?: number | null;
    // How the project's pull requests are merged. Optional for the same reason.
    merge_method?: MergeMethod;
    // Autopilot for the whole project (tasks and features may still say
    // otherwise) and, when the circuit breaker paused it, why. Optional for the
    // same reason as merge_method.
    autopilot?: boolean;
    autopilot_paused_reason?: string | null;
    autopilot_when_stuck?: AutopilotWhenStuck;
    // Auto-merge: a task that reaches Review with its checks and evidence in is
    // merged by Friday when counter_merge agrees. Optional for the same reason.
    auto_merge?: boolean;
    // Autopilot budgets (Chunk D): the most agent turns and wall-clock hours one
    // feature may use before its automatic decisions park; null means no cap.
    autopilot_max_turns?: number | null;
    autopilot_max_hours?: number | null;
    // The three rungs a stage's `rung` resolves through, always filled in: a
    // project that has never chosen one gets the defaults. Optional: older
    // fixtures need not carry it.
    model_ladder?: ModelLadder;
    // The project's media choices and per-run media budget, defaults filled in
    // (Project settings, Video). Optional for the same reason as above.
    video?: ProjectVideoSettings;
  };
  repos: Repo[];
  labels: Label[];
  members: (User & { project_role: string })[];
  workflows: { id: number; name: string; description: string; source: string; target?: WorkflowTarget }[];
  spend: number;
}

export interface TaskDetail {
  task: Task;
  parent: { id: number; title: string; status: string; task_number?: number } | null;
  subtasks: Task[];
  comments: Comment[];
  questions: Question[];
  activity: Activity[];
  runs: Run[];
  followups: Followup[];
  updates: TaskUpdate[];
  activeRun: Run | null;
  // Files attached to this ticket. Optional so older fixtures and the assistant's
  // lighter payloads do not have to carry it.
  attachments?: Attachment[];
  // Recorded flows, newest first. Optional for the same reason as attachments.
  evidence_sets?: EvidenceSet[];
  // Whether the branch's flows are being re-recorded right now.
  reverify?: { running: boolean; started_at: string | null };
  // Every message sent to any of this task's runs, oldest first, each carrying its
  // run_id, so the thread does not fetch per run. Optional for the same reason as
  // attachments.
  messages?: RunMessage[];
  // Task #79: the other tickets from this one's whiteboard breakdown it waits on,
  // and the ones waiting on it - the full task_deps relation, regardless of status.
  blockers: TaskDep[];
  blocking: TaskDep[];
  // Every checkpoint the counter agent decided (or is deciding, or left for a
  // person) on this task, oldest first. Optional for the same reason as
  // attachments: older fixtures and the assistant's lighter payloads.
  decisions?: Decision[];
  // What the task's workflow works on: the product repositories ('code') or the
  // project's video workspace ('video'). Drives the tab labels and the rail.
  target: WorkflowTarget;
}

// Portability: moving a task or a project between Fridays as a plain JSON file.
// These are the preview and result shapes the import dialogs render - what an
// import would create (a preview, before anything is written) and what it did
// create (a result, after). See services/portability/ on the server.

export interface TaskImportPreview {
  title: string;
  description: string;
  priority: string;
  // The first exported repo, kept for a reader that only ever showed one.
  repo_hint: string | null;
  // Every exported repo's name, in export order - the confirm dialog shows one
  // "Repository here" select per entry.
  repos_hint: string[];
  workflow_hint: string | null;
  labels: string[];
  subtasks: number;
  plans: number;
  runs: number;
  attachments: number;
  // Documents the task (or a subtask) refers to by @doc:<slug>: which ones the
  // target project already has, and which it would create.
  docs: { create: string[]; existing: string[] };
  // Set when a task in this project already carries this bundle's origin - the
  // export has landed here before. Lets the confirm dialog offer a skip
  // instead of creating a duplicate.
  already_imported: { task_id: number; display: string } | null;
}

export interface TaskImportSuggestion {
  repos: Array<{ name: string; repo_id: number | null }>;
  workflow_id: number | null;
}

export interface TaskImportResult {
  task_id: number;
  notes: string[];
  // The bundle's own task id, as a string - a project import uses it to
  // resolve depends_on edges between the tasks it just wrote.
  key?: string | null;
  // True when this bundle's origin matched an existing task in the project and
  // `skip_if_imported` was set - task_id is the existing task, and nothing new
  // was written.
  skipped?: boolean;
  // The task's own title, its display id (e.g. "FRI-42" or "#7") the way the
  // board would show it, and its landing status - filled from the existing
  // task when `skipped` is true, so the result dialog always has something to
  // say even on a plain success with no notes.
  title: string;
  display: string;
  status: 'backlog' | 'done';
  // What this import actually wrote. Zero across the board when `skipped`.
  created: { subtasks: number; comments: number; attachments: number; docs: number; labels: number };
}

export interface ProjectImportPreview {
  name: string;
  repos: string[];
  workflows: string[];
  labels: number;
  tasks: number;
  memory_files: number;
  docs: number;
  // True when a project already exists on this instance under the same name
  // (case-insensitive) - the import dialog pre-fills a different name instead
  // of letting the first Import click fail.
  name_taken: boolean;
}

export interface ProjectImportResult {
  project_id: number;
  // The name the project actually landed under.
  name: string;
  notes: string[];
  created: {
    tasks: number;
    backlog: number;
    done: number;
    skipped: number;
    repos: number;
    workflows: number;
    labels: number;
    docs: number;
    memory_files: number;
    lessons: number;
    edges: number;
  };
}

// What POST /api/imports hands back once a file has been staged: a token the
// preview and confirm routes refer to instead of re-sending the file, which
// kind of bundle it was, and - when there is enough to show one yet - its
// preview. A task bundle uploaded with no `project_id` carries `summary: null`
// until the project-scoped preview route fills it in.
export interface ImportUpload {
  token: string;
  kind: 'task' | 'project';
  summary: TaskImportPreview | ProjectImportPreview | null;
}

// Why no steerable handle exists for this run right now, so the composer can pick
// its own wording instead of rendering a server sentence. Mirrors runner.ts.
export type NotLiveReason = 'restarted' | 'between_stages' | 'waiting' | 'finished';

// What each answer to "the plan was already written, what now?" would rerun, read
// from the run as it stands, plus whether the run can be talked to right now.
// Mirrors runner.interventionOptions.
export interface InterventionOptions {
  can_replan: boolean;
  plan_stage: string | null;
  current_stage: string | null;
  replan_reruns: string[];
  append_reruns: string[];
  // A steerable handle exists for this run right now.
  live: boolean;
  // The default target role for a message, e.g. 'implementer' for an ordinary stage.
  live_role: string | null;
  // Every steerable role. Only the stage's worker is steerable today.
  roles: string[];
  not_live_reason: NotLiveReason | null;
}

// A message sent to a run's agent, as opposed to an intervention (which amends
// the spec). Mirrors runner.ts's run_messages table.
export const MESSAGE_MODES = ['now', 'interrupt'] as const;
export type MessageMode = (typeof MESSAGE_MODES)[number];
export type RunMessageStatus = 'pending' | 'sent' | 'delivered' | 'expired';

export interface RunMessage {
  id: number;
  // The run it was sent to. Present on TaskDetail.messages, which spans every
  // run of a task; the per-run endpoint may leave it out.
  run_id?: number;
  stage_id: string;
  // The role the message was addressed to, or null on one sent before roles
  // existed - the column is nullable and the server sends what it holds.
  role: string | null;
  body: string;
  mode: MessageMode;
  status: RunMessageStatus;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  author_name: string | null;
}

export interface SendRunMessageResult {
  delivered: 'now' | 'stage-boundary';
  message_id: number;
}

// ---------- the box ----------
//
// The one text box on the task page never asks a person to pick a mechanism.
// services/taskChat.ts reads the task and says what Send would do right now; the
// page shows that as the button's label, and the same resolver performs it
// (docs/task-page-plan.md).
export const COMPOSER_ACTIONS = ['answer', 'message', 'amend', 'change', 'spec'] as const;
export type ComposerAction = (typeof COMPOSER_ACTIONS)[number];

export interface ComposerState {
  // answer: an open question. message: the agent working right now. amend: the
  // run, at its next stage boundary. change: a quick change on the finished
  // branch. spec: an update on a task that has not started.
  action: ComposerAction;
  // The Send button's label, and the line under the box that says what happens.
  label: string;
  helper: string;
  question_id: number | null; // answer
  run_id: number | null; // message, amend
  // message only: a live handle exists, so an interrupt is possible.
  can_interrupt: boolean;
  // amend only: the plan stage has passed, so the words could also rewrite the plan.
  can_replan: boolean;
  // change only: the task has recorded flows, re-recorded once the change lands.
  reverify: boolean;
  // The read-only discussion agent can take a question right now (false while it
  // is already answering one).
  can_ask: boolean;
  // What the task's workflow works on. A video task's change re-renders the cut
  // rather than re-recording flows, so `reverify` is always false for it.
  target: WorkflowTarget;
}

// How the words are sent. send follows ComposerState.action; the rest are the
// box's menu. ask: the discussion agent answers and nothing changes. note: a
// comment for the team. interrupt: a message that cancels the tool in flight.
// replan: an amendment that rewrites the plan and reruns what followed it.
export const SAY_MODES = ['send', 'ask', 'note', 'interrupt', 'replan'] as const;
export type SayMode = (typeof SAY_MODES)[number];

export interface SayRequest {
  text: string;
  mode?: SayMode;
}

export interface SayResult {
  // What was done with the words.
  action: ComposerAction | 'ask' | 'note';
  // Friday's one-line acknowledgement, shown in the thread the moment Send resolves.
  ack: string;
  question_id?: number;
  message_id?: number;
  delivered?: 'now' | 'stage-boundary';
  // change: whether it waits for the current run to finish first.
  queued?: boolean;
  update_id?: number;
  comment_id?: number;
}

// The per-stage chat (docs/task-chat-plan.md): once a run exists, the Chat tab
// shows one tab per stage and the box sends to the open one. What Send does
// depends only on that stage's state, so the request is the words and the files
// staged with them, and the result says which of the four deliveries happened.
//
// now: the stage's agent is live and read it on stdin. boundary: the stage is
// running but not reachable (reattached after a restart), so it waits for the
// next stage boundary. revise: the stage was done, failed, stopped or waiting
// at its gate; its session was resumed with the words and the stages behind it
// were reset. held: the stage has not started; the words are delivered as its
// first user message when it does.
export const STAGE_SAY_DELIVERIES = ['now', 'boundary', 'revise', 'held'] as const;
export type StageSayDelivery = (typeof STAGE_SAY_DELIVERIES)[number];

export interface StageSayRequest {
  text: string;
  // Files the box uploaded against the task (POST /attachments, owner_kind=task)
  // and is sending with these words, the same pool the pre-run composer stages
  // into. They are staged into the run's worktree and named to the agent after
  // the words, then marked sent so the box stops offering them.
  attachment_ids?: number[];
}

export interface StageSayResult {
  delivery: StageSayDelivery;
  // revise: the ids of the stages reset to pending behind the revised one.
  restarted: string[];
  // now / boundary: the run_messages row. held: the run_interventions row, which
  // DELETE /runs/:id/held/:interventionId withdraws until it is delivered.
  message_id?: number;
  intervention_id?: number;
}

// A file attached to a task or a whiteboard, or held against a bucket token until
// the thing it belongs to exists. Content-addressed on the server, so the same
// image attached twice is stored once.
export interface Attachment {
  id: number;
  owner_kind: string;
  owner_id: number;
  bucket: string | null;
  kind: 'input' | 'evidence';
  sha256: string;
  filename: string;
  media_type: string;
  bytes: number;
  title: string | null;
  created_by: number | null;
  created_at: string;
  // Evidence only: the run, stage and check round it came from, and its set
  // when it belongs to a recorded flow. Null on files a person attached.
  run_id?: number | null;
  stage_id?: string | null;
  round?: number | null;
  set_id?: number | null;
  // Input only: when this file went out with a message - null while it is still
  // staged in the composer for the next one - and the run message that carried
  // it, on the files sent to a live run. Optional here for the same reason as
  // the evidence fields: older fixtures need not carry them, and a payload that
  // omits sent_at reads as "already said" rather than as staged.
  sent_at?: string | null;
  message_id?: number | null;
}

// One step of a recorded flow. Mirrors services/evidence.ts.
export interface EvidenceStep {
  name: string;
  at: number | null;
  status: 'passed' | 'failed' | 'skipped';
  error: string | null;
  attachment_id: number | null;
  // A cut's audio fingerprint for this scene; absent when there is none.
  audio_hash?: string;
}

// A recorded flow: what a verification stage drove and captured, as a set the
// ticket renders as a storyboard. A rerun records a new set beside the old one.
export interface EvidenceSet {
  id: number;
  task_id: number;
  run_id: number | null;
  stage_id: string;
  round: number | null;
  status: 'passed' | 'failed' | 'error';
  flow: string;
  target: { kind: string; url: string } | null;
  video_attachment_id: number | null;
  steps: EvidenceStep[];
  // The fingerprint of a cut's whole mixed track; absent on older sets.
  audio_hash?: string;
  summary: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  // Visual regression: pinned as the flow's baseline, and how far this
  // recording drifted from the baseline (null when there is none, or when
  // this is the baseline). Optional so older fixtures need not carry them.
  baseline?: boolean;
  drift?: { baseline_id: number; changed: number; compared: number } | null;
}

// What POST /api/tasks/:id/evidence/generate started. Which of the two
// mechanisms ran is decided by the branch, not by the person pressing the
// button (services/generateEvidence.ts): 'reverify' re-records the flows the
// branch already carries, with no agent and no run of its own; 'record' starts
// a one-stage run whose agent writes the first flow, and names it in `run_id`
// so the page can follow along.
export interface GenerateEvidenceResult {
  mode: 'reverify' | 'record';
  run_id: number | null;
}

// ---------- Videos tab (docs/video-plan.md, Sub-project 3) ----------

// Where a video task stands, derived on the server from the task and its open
// gate. The first four are the life of one video; `done` and `failed` end it.
export const VIDEO_STATUSES = [
  'storyboarding',
  'storyboard_ready',
  'producing',
  'cut_ready',
  'done',
  'failed',
] as const;
export type VideoStatus = (typeof VIDEO_STATUSES)[number];

// One card on the Videos tab: a task whose workflow targets video.
// still_attachment_id is the first still of the latest cut (GET
// /api/attachments/:id), or null before a cut exists.
export interface VideoCard {
  task_id: number;
  task_number: number;
  title: string;
  status: VideoStatus;
  // The word the card shows: "Storyboarding", "Storyboard ready for you", ...
  status_label: string;
  still_attachment_id: number | null;
  created_at: string;
  updated_at: string | null;
}

// POST /projects/:projectId/videos. The text is the whole ask, format and
// length chips already appended as plain lines; the bucket is the attachment
// token the box uploaded against.
export interface VideoCreateBody {
  text: string;
  attachment_bucket?: string | null;
}

// What POST /projects/:projectId/videos hands back: the new task and its runs.
export interface VideoCreated {
  task_id: number;
  task_number: number;
  run_ids: number[];
}

// ---------- media providers (docs/video-plan.md, Sub-project 4) ----------

// What a video run can ask Friday to generate. Sound effects are `music` with
// `sound_effect: true`, not a capability of their own.
export const MEDIA_CAPABILITIES = ['clip', 'still', 'voice', 'music'] as const;
export type Capability = (typeof MEDIA_CAPABILITIES)[number];

export const MEDIA_PROVIDERS = ['google', 'openai', 'elevenlabs', 'runway', 'kling', 'local', 'fake'] as const;
export type ProviderId = (typeof MEDIA_PROVIDERS)[number];

export const MEDIA_ASPECTS = ['16:9', '9:16', '1:1'] as const;
export type MediaAspect = (typeof MEDIA_ASPECTS)[number];

// Which ProjectVideoSettings field names the default for each capability.
export const CAPABILITY_SETTING = { clip: 'footage', still: 'stills', voice: 'voice', music: 'music' } as const;

// The four request shapes. `image` is a reference image inside the run's
// worktree; a vendor with no duration parameter (Lyria) returns music at
// whatever length it came out, and the composition trims or loops it.
export interface ClipRequest {
  prompt: string;
  seconds: number;
  aspect: MediaAspect;
  resolution?: string | null;
  image?: string | null;
  model?: string | null;
}
export interface StillRequest {
  prompt: string;
  aspect: MediaAspect;
  model?: string | null;
}
export interface VoiceRequest {
  text: string;
  voice?: string | null;
  model?: string | null;
}
export interface MusicRequest {
  prompt: string;
  seconds: number;
  sound_effect?: boolean;
  model?: string | null;
}

// What every POST /api/media/:kind carries besides the request itself: `out`
// is where the file goes and must resolve inside the run's worktree; a
// `provider` overrides the project's choice for this call.
export interface MediaCallFields {
  out: string;
  scene?: string | null;
  stage_id?: string | null;
  provider?: ProviderId | null;
}

// A finished generation. `file` is the path written, whose extension is the
// produced file's even when `out` named another; `seconds` is null for a still.
export interface MediaResult {
  job_id: number;
  file: string;
  provider: ProviderId;
  model: string;
  cost_usd: number;
  seconds: number | null;
  cached: boolean;
}

// A generation still with the vendor (HTTP 202): ask again with
// GET /api/media/jobs/:jobId until it answers with a MediaResult or an error.
export interface MediaPending {
  job_id: number;
  status: 'pending' | 'running';
}

export const MEDIA_ERROR_CODES = [
  'unauthorized',
  'bad_request',
  'no_provider',
  'over_budget',
  'vendor_refused',
  'vendor_timeout',
] as const;
export type MediaErrorCode = (typeof MEDIA_ERROR_CODES)[number];

// Every failed media call answers with this body.
export interface MediaErrorBody {
  error: string;
  code: MediaErrorCode;
}

export const MEDIA_JOB_STATUSES = ['pending', 'running', 'done', 'failed'] as const;
export type MediaJobStatus = (typeof MEDIA_JOB_STATUSES)[number];

// One generation as the Runs tab and Usage read it: estimate_usd is what the
// registry priced it at before the call, cost_usd what it actually cost (zero
// for a cache hit and for a failure).
export interface MediaJob {
  id: number;
  project_id: number;
  task_id: number;
  run_id: number | null;
  stage_id: string | null;
  scene: string | null;
  kind: Capability;
  provider: ProviderId;
  model: string;
  status: MediaJobStatus;
  estimate_usd: number;
  cost_usd: number;
  seconds: number | null;
  cached: boolean;
  attachment_id: number | null;
  error: string | null;
  error_code: MediaErrorCode | null;
  created_at: string;
  finished_at: string | null;
}

// What a unit of a model is priced per: a second of video, an image, a
// thousand characters of speech, a minute of audio, a whole song, or one
// fixed-length clip.
export const MEDIA_PRICE_UNITS = ['second', 'image', 'kchar', 'minute', 'song', 'clip'] as const;
export type MediaPriceUnit = (typeof MEDIA_PRICE_UNITS)[number];

// One priced row of the provider registry, keyed on model and resolution.
// `confirmed` is false until the provider's driver step has checked the price
// and id against the vendor's own documentation; `seen` is when it was read.
export interface MediaModel {
  provider: ProviderId;
  capability: Capability;
  model: string;
  resolution: string | null;
  unit: MediaPriceUnit;
  price_usd: number;
  sound_effect?: boolean;
  label: string;
  seen: string;
  confirmed: boolean;
}

// A project's choice for one capability.
export interface MediaChoice {
  provider: ProviderId;
  model: string;
  voice_id?: string | null;
}

export const DEFAULT_MEDIA_BUDGET_USD = 10;

// projects.video: one choice per capability (null when none is chosen) and
// the most one run may spend on media, in dollars.
export interface ProjectVideoSettings {
  footage: MediaChoice | null;
  stills: MediaChoice | null;
  voice: MediaChoice | null;
  music: MediaChoice | null;
  budget_usd: number;
}

// ---------- media providers in Settings (docs/video-plan.md, Sub-project 4) ----------

// The instance settings that configure media providers. Every key except the
// two URLs is a secret and comes back masked from GET /api/settings.
export const MEDIA_SETTING_KEYS = [
  'gemini_api_key',
  'openai_api_key',
  'elevenlabs_api_key',
  'runway_api_key',
  'kling_access_key',
  'kling_secret_key',
  'comfyui_url',
  'local_speech_url',
] as const;
export type MediaSettingKey = (typeof MEDIA_SETTING_KEYS)[number];

// One provider as Settings and the project Video tab see it. `fields` are the
// settings keys it needs; `configured` says every one is filled in, `available`
// that this server has a driver for it, and `connected` that the driver says it
// can be used right now.
export interface MediaProviderStatus {
  id: ProviderId;
  label: string;
  capabilities: Capability[];
  fields: MediaSettingKey[];
  configured: boolean;
  available: boolean;
  connected: boolean;
}

// GET /api/media-providers: every provider and every priced model, so the
// Video tab can offer the connected providers' models.
export interface MediaProvidersResponse {
  providers: MediaProviderStatus[];
  models: MediaModel[];
}

// Whether one of the Local provider's URLs answered.
export interface MediaUrlProbe {
  key: 'comfyui_url' | 'local_speech_url';
  ok: boolean;
  message: string;
}

// POST /api/media-providers/:id/test. `available` is false for a provider whose
// driver this server does not have yet; `urls` is only set for Local.
export interface MediaProviderTestResult {
  ok: boolean;
  available: boolean;
  message: string;
  urls?: MediaUrlProbe[];
}

// Media spend for the Usage page, from media_jobs: totals over the same windows
// as the per-project table, then per provider, per project and per day.
export interface MediaSpendRow {
  total_usd: number;
  month_usd: number;
  week_usd: number;
  today_usd: number;
  jobs: number;
}
export interface MediaProviderSpend extends MediaSpendRow {
  provider: ProviderId;
}
export interface MediaProjectSpend extends MediaSpendRow {
  project_id: number;
  project_name: string;
}
export interface MediaDaySpend {
  day: string;
  cost_usd: number;
}
export interface MediaUsage {
  totals: MediaSpendRow;
  by_provider: MediaProviderSpend[];
  by_project: MediaProjectSpend[];
  by_day: MediaDaySpend[];
}

// ---------- proposed tasks (docs/autopilot-plan.md, Chunk E) ----------

// Where a proposal came from: a stage's own `proposals` list, a project-scope
// lead's `subtasks`, or a finished stage's single `proposed_task` follow-up.
export const PROPOSAL_SOURCES = ['stage', 'lead_spawn', 'follow_up'] as const;
export type ProposalSource = (typeof PROPOSAL_SOURCES)[number];
export const PROPOSAL_STATUSES = ['pending', 'accepted', 'rejected', 'merged'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

// A task a stage drafted instead of doing. Nothing exists on the board for it
// until it is accepted, which goes through the same createTask() every other
// path uses; a merged one turned out to duplicate an existing task and became
// a comment on it. `depends_on` holds task ids and, for a proposal that waits
// on another of the same batch, "proposal:<id>" until that one is accepted.
export interface TaskProposal {
  id: number;
  project_id: number;
  umbrella_id: number | null;
  source_task_id: number;
  source_run_id: number | null;
  source_stage_id: string;
  source: ProposalSource;
  title: string;
  description: string;
  depends_on: (number | string)[];
  // The task that proposed it cannot continue until this one is done.
  blocks_me: boolean;
  status: ProposalStatus;
  created_task_id: number | null;
  merged_into_task_id: number | null;
  decided_by: number | null;
  decided_via: 'person' | 'counter' | null;
  reason: string;
  created_at: string;
  decided_at: string | null;
}

export interface TaskProposals {
  // The umbrella these belong to (the task the request named).
  umbrella_id: number;
  proposals: TaskProposal[];
  // How many tasks the umbrella holds, and the most it may hold.
  children: number;
  ceiling: number;
}

export interface AcceptProposalBody {
  title?: string;
  description?: string;
  // Task ids (siblings under the same umbrella) the new task waits for.
  depends_on?: number[];
}

// docs/autopilot-plan.md, Chunk G2: why a task needs a person although Autopilot
// is meant to be driving it. 'decision' is a gate, question or check the counter
// agent left standing; 'proposal' is a task an agent proposed that nobody has
// accepted; 'budget' is a Ready task held back because its feature spent a cap.
export interface NeedYouItem {
  kind: 'decision' | 'proposal' | 'budget';
  // One line, in the words the card shows.
  why: string;
}

export interface NeedYou {
  // How many tasks need a person: the number of entries in tasks.
  count: number;
  // Keyed by task id (the umbrella's, for a proposal).
  tasks: Record<string, NeedYouItem>;
}

// What POST /projects/:projectId/plan/from-ticket hands back: a breakdown of the
// drafted ticket, plus the plan session Friday opened for it so the feature has a
// whiteboard to return to.
export interface TicketBreakdownResult extends BreakdownResult {
  session_id: number;
}

// docs/autopilot-plan.md, Chunk G2: what the feature page reads. One row per
// child in dependency order, every decision made under the feature, and what it
// has spent against the caps of Chunk D.
export interface FeatureChild {
  id: number;
  task_number?: number;
  title: string;
  status: string;
  pr_urls: string[];
  // Task ids this child waits for that are still not done.
  waits_for: number[];
  decision_count: number;
}

export interface FeatureDecision extends Decision {
  task_number?: number;
  task_title: string;
}

export interface FeatureDetail {
  umbrella_id: number;
  // Whether Autopilot drives the feature, and the level whose setting says so.
  driving: boolean;
  plan_doc: { id: number; title: string; slug: string; handoffs: number } | null;
  children: FeatureChild[];
  decisions: FeatureDecision[];
  spend: { turns: number; hours: number; max_turns: number | null; max_hours: number | null };
  shipped_at: string | null;
}

// The assistant's computer-use stop (docs/cognitive-architecture-plan.md, "The stop").
export interface ComputerStopResult {
  ok: true;
  jobs: number;
}

export interface ComputerStatus {
  halted: string | null;
}

// What the operator may do on this machine without asking; high-risk steps always ask.
export interface ComputerSettings {
  policy: { medium: 'auto' | 'ask' };
}

// What the assistant remembers about a person (docs/cognitive-architecture-plan.md, "Assistant memory").
export type MemoryKind = 'fact' | 'preference' | 'episode' | 'relationship';

export interface AssistantMemory {
  id: number;
  user_id: number;
  kind: MemoryKind;
  text: string;
  keywords: string[];
  importance: number;
  confidence: number;
  times_used: number;
  source: 'turn' | 'job' | 'human';
  source_id: number | null;
  status: 'active' | 'retired';
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

// What a person is working toward over days (docs/cognitive-architecture-plan.md, "Goals").
export type GoalStatus = 'active' | 'paused' | 'done';

export interface AssistantGoal {
  id: number;
  user_id: number;
  project_id: number | null;
  task_id: number | null;
  title: string;
  status: GoalStatus;
  priority: number;
  deadline: string | null;
  next_action: string;
  notes: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

// A reusable procedure the operator learned for a person (docs/cognitive-architecture-plan.md, "Skills and learning").
export interface Skill {
  id: number;
  user_id: number;
  name: string;
  description: string;
  keywords: string[];
  body: string;
  version: number;
  status: 'active' | 'retired';
  times_used: number;
  times_succeeded: number;
  times_failed: number;
  created_at: string;
  updated_at: string;
}

export interface SkillVersion {
  id: number;
  skill_id: number;
  version: number;
  body: string;
  reason: string;
  source: 'learner' | 'human';
  status: 'proposed' | 'accepted' | 'rejected';
  job_id: number | null;
  created_at: string;
  decided_at: string | null;
}

export interface SkillProposal {
  version: SkillVersion;
  skill: Skill;
  is_new: boolean;
}
