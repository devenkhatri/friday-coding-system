# Product tasks plan: one task across every repository

A task in Friday should describe a change to the product, not a change to a repository.
The person filing it says "the orders screen should show the new field" and Friday works out that this touches the backend, the web app, and the mobile app.
Today a task is bound to a list of repositories, fans out into one blind run per repository, and leaves the person to pick the repositories up front.
This plan turns that into a product task: repositories are Friday's concern, a task carries one number and one review, and the runs under it coordinate instead of guessing.
It was first written on 2026-09-06 against `main` at c1032f0 and re-based the same day against `main` at af10c1f, after the dashboard, memory, portability, and task-creation programs merged.
It ships as stacked pull requests, foundation first, each green on its own, and each phase has an exit criterion.
The work happens on branch `friday/product-tasks` in the worktree `C:/Users/Jwal/Desktop/Friday-product-tasks`.

## The principle

From the conversation that started this plan, in the words of the people who will use it:

- Execution is per task, not per repository.
- A task should search every repository it needs to and act wherever the work is.
- Repositories are never linked to a task automatically.
  Attaching one is an explicit override for someone who already knows where the work is.
- Several pieces of work can run in parallel under the hood, one per repository, but they live under one task number and one ticket.
- A layperson does not understand "repository".
  They understand "product".
  The board, the ticket, and the review speak product language, and repository names appear as detail, never as a decision.

## Where the code stands today

### One run per repository, each blind to the others

`runner/lifecycle.ts` `startTaskForRepos()` creates one run row, one branch `friday/<num>-<slug>-<repo>`, and one worktree per repository, and starts them all at once.
Every run gets the same workflow and the same task description as input.
There is no ordering, no shared result, and no stage that sees more than one repository.

Each stage runs with the worktree as its working directory and is told "Work only in this directory" (`runner/prompts.ts`).
The memory program's Phase 4 already scopes what a run hears about the project's other repositories: `syncedReposBlock()` in `runner/prompts.ts` includes a sibling's conventions digest only when the task links that repository or names it in its text, and otherwise emits one line, "Other repositories in this project: name (path), ...".
So a run knows the siblings exist and where their checkouts are, but not what role each plays, not where a sibling run's worktree is, and nothing about a sibling's routes, exported clients, or data shapes.
The digest comes from `services/repoContext.ts`, is written by the `repo_digest` built-in agent, and is regenerated only when the conventions hash changes.

`services/worktreeGuard.ts` blocks writes into another run's worktree and deliberately allows reads.
Sibling worktrees of one task sit next to each other under `WORKTREES_DIR`, so an agent could read the backend checkout while working on the web one.
Nothing tells it the sibling worktree exists, so it happens only by accident.

### Repositories are chosen by the person, or silently for them

The task-creation program moved the start precedence into `services/startTask.ts`: an explicit request, then the task's own repositories, then the project's first repository.
`services/scheduler.ts` carries a second copy of the same precedence for auto-run, with the project's default repository ahead of the first.
`startPreconditions()` refuses "create and start in one press" when the project has no repository at all, which is right and stays.
The assistant's `start_task` action and the `start: true` flag on task creation both go through `startTask()`, so there is one place to change.

The new task dialog (`pages/board/newTask/`) is three steps: ask in your own words, watch Friday draft, review the ticket.
The review step shows a Repository select in its compact row and repository chips under "More options", and `useNewTaskForm.ts` pre-fills the choice with the project's default repository, falling back to the first.
The board's play button and the dialog's Start working both confirm before starting a task on more than one repository.
The Repositories settings tab has a star that sets the project's default repository, labelled "New tasks default to X".

### Two half-features for breaking work down

A task can have a `parent_id`, one level deep.
The parent's overview lists its children with a done count, the child's header links back, and the runner adds one line to the child's prompt.
Nothing reacts to a child finishing, the children have no order, and the parent can itself be run like any task.

Separately, the whiteboard breakdown creates a batch of flat tasks with `task_deps` edges (`routes/tasks.ts`, the batch route), a DAG with `plan` and `overlap` reasons.
The scheduler and the board honour the edges: a task waits until what it depends on is done.
Those tasks have no parent, so the breakdown has no face on the board, no aggregate progress, and no home for the plan that produced it.

The portability program exports a task with its repositories by name and its subtasks whole, recursively, and the import writes `task_repos` and `parent_id` back (`services/portability/taskExport.ts`, `taskImport.ts`).
Phase 5 must keep an imported parent-with-children valid under the umbrella rules.

### What already fits

- `StageDef` in `packages/shared/src/api.ts` has a `gate: 'auto' | 'human'` and an optional `check`, and every built-in workflow uses both.
  The audit approval and the cross-repository verify need nothing new in that vocabulary.
  The zod shape is `stageFields` in `packages/server/src/workflow-schema.ts`.
- Task docs and the `.friday/docs` staging into worktrees already carry a document from a person to every stage.
  A stage output written as a task doc reaches every later stage for free.
- The run strip on the board already renders one strip per repository for a multi-repository task, with the repository name when the task has more than one.
- `finalize.ts` already opens one PR per run, writes the summary comment once per task ("for a run that finished beside its siblings and for the last one standing"), and the board's Merge All panel already handles several PRs on one task.
- `repoContext.ts` already regenerates a per-repository digest only when a fingerprint changes, through a built-in agent an admin can re-point in Settings.
  The interface manifest below is a second digest on the same mechanism.
- `runs.context_chars` (migration 0036) already measures what a prompt carries, so the cost of the manifests and the sibling block is a number from day one.
- Migrations ran to 0039 when this plan was written; main took 0040 for lesson categories while the work was in flight, so this plan's four are 0041 to 0044.

## The flow we want

This is the walkthrough for the task that prompted the plan: "Check which APIs exist in the backend but not in the web and mobile apps, list them, and integrate the missing ones in both."

1. **Create.**
   The person types the description into the ask step.
   The review step's compact row shows Workflow and Priority; Repository moves under "More options" and starts empty.
   The drafter knows the project's repositories and their roles, and the ticket it hands back says, in product terms, what it thinks the task touches.
   The workflow defaults to the project's cross-repository workflow when the project has more than one repository.
2. **Scope.**
   The run starts with a project-scope stage.
   It works in a task workspace that holds a worktree for every repository in the project, is told their roles and paths, and reads whichever it needs.
   It writes one task doc, the audit: each backend endpoint, whether web and mobile call it, and a per-repository plan.
   It emits a stage result naming the repositories that need changes.
3. **Approve.**
   The scope stage is gated on a human.
   The board card shows the existing "needs your review" state.
   The person reads the audit in product language, strikes an endpoint if they want, and approves.
   This is the moment the task's repositories are decided, by the agent and confirmed by the person, never picked blind up front.
4. **Fan out.**
   One run per repository the audit named, on its own branch and worktree, each holding the audit plus only its own slice of the plan.
   Repositories the audit did not name get no run and no empty PR.
   Runs start in dependency order: the backend first when it has changes, the clients when it finishes, or immediately when the backend needs nothing.
   The board shows one strip per running repository, and a waiting client shows "waiting on backend".
5. **Verify.**
   When the per-repository runs finish, one more project-scope stage reads every worktree and judges the whole: every endpoint from the audit is called from both clients, and the shapes match the backend.
   A failure sends the offending repository's stage around again, the same way a check loop does inside one repository today.
6. **Review.**
   The card lands in Review with the PRs listed together and the merge order stated in the run summary.
   One ticket, one review, several PRs.
   Reflection runs as for any task.

Running an ordinary single-repository workflow on a product task still works.
Friday scopes it the same way, and when the audit names one repository the task runs exactly as a single-repository task does today.

## Decisions

Made in the conversation that produced this plan:

- **Per-repository runs inside one task, not child tasks per repository.**
  Child tasks per repository would put repositories on the board, which is exactly what the principle forbids.
  Child tasks stay for breaking work down by feature (Phase 5).
- **No automatic repository linking.**
  A task carries no repositories until the scope stage names them or a person attaches one explicitly.
  The silent first-repository fallback is removed from both `startTask.ts` and the scheduler.
- **The scope stage is where repositories are decided, and it is gated on a human by default.**
  The gate is the safety net for a wrong scope, and it is the "list me down" moment the example task asks for.
- **A stage gets a scope, `repo` or `project`.**
  Nothing else in the workflow vocabulary changes.
  Parallelism lives in the runner's fan-out, not in the workflow shape, so the retired "parallel stages" model does not return.
- **Umbrella tasks replace both half-features.**
  A parent is not runnable, a breakdown always produces a parent with children, and the dependency edges live between the children.

Made while re-basing the plan on the merged code:

- **The project's default repository stays, as an explicit choice.**
  A person set it on purpose in Settings, so a task with no attached repositories may run a repository-scope-first workflow on it.
  The dialog shows that as a visible "runs on X, the project default" line rather than a pre-filled picker, so nothing is silent.
  A project with one repository needs no decision at all and behaves exactly as today.
- **A project with several repositories, no default, no attached repositories, and a repository-scope-first workflow is refused** with a message that names the cross-repository workflow as the fix.
- **Phase 1 builds on the memory program's sibling block** rather than adding a second one: `syncedReposBlock()` gains roles, the sibling run's worktree path, and the manifest, and keeps its relevance rule and its budget.

Still open, with the recommendation first:

- **Repository roles: inferred and confirmed (recommended), declared by hand, or inferred only.**
  A read-only built-in agent proposes the role and the edges from package manifests and existing client code, and the Repositories settings tab shows them for a person to correct.
- **Per-repository default workflow.**
  A web repository wants "Verify in browser", a backend wants an API test stage.
  Recommended: an optional default workflow on the repository, used for that repository's fan-out run when the task's workflow has no repository-scope stages of its own.
  If this proves confusing, the fan-out reuses the task's workflow everywhere.
- **Whether the scope gate can be set to auto per workflow.**
  Recommended: yes, it is an ordinary `gate` field, and the built-in seed sets `human`.

## How the work is run

- One worktree, `C:/Users/Jwal/Desktop/Friday-product-tasks`, on `friday/product-tasks` off `main` at af10c1f, with `npm ci` run there.
  The main checkout serves the live instance on port 4520 and is never edited by this program.
- Steps whose files are disjoint run as parallel sonnet agents; steps that share a file run one after the other, or the shared edit is made first by the session so the agents start from a tree that typechecks.
- Agents never commit, and never run `git stash`, `checkout`, `reset`, or `clean`.
  The session runs the four checks (typecheck, lint, format:check, test) and commits one step at a time.
- Nothing is pushed and no PR is opened until asked.

## Phase 1 - Repositories Friday understands

No schema change to tasks or runs.
Every existing workflow behaves better on a multi-repository task at the end of this phase, and nothing else changes.

### 1a. Roles and edges

Migration `0041-repos-role-consumes` adds `role` (`TEXT`, nullable, one of `backend | web | mobile | library | infra | other`) and `consumes` (`TEXT NOT NULL DEFAULT '[]'`, a JSON list of repository ids in the same project) to `repos`.
Update `db/rows.ts` `RepoRow`, the `Repo` payload in `packages/shared/src/api.ts` (`role: RepoRole | null; consumes: number[]`), and `makeRepo` in `test/fixtures.ts`.
`PATCH /projects/:id/repos/:repoId` in `routes/projects.ts` accepts `role` and `consumes` beside `default_branch`, validated with zod, and a `consumes` id outside the project is a 400.
The Repositories settings tab gains a role select and a "consumes" multi-select on each row, admin only, saved through that PATCH.
The project export in `services/portability/projectExport.ts` carries `role` and the `consumes` edges by repository name, and the import restores them.

### 1b. Role inference

A `repo_roles` built-in agent (`BuiltinAgentKey`, `BUILTIN_AGENTS` in `services/builtinAgents.ts`, default haiku, low effort) proposes a role and edges for a repository that has none, from its package manifests, framework markers, and existing HTTP client code, on that repository's next sync in `services/repoContext.ts`.
The proposal is written to `repos.role` and `repos.consumes` and flagged as proposed (`role_source TEXT NOT NULL DEFAULT 'proposed'`, same migration as 1a, `'set'` once a person saves the row) so the settings tab can show "Friday's guess" until confirmed.

### 1c. Interface manifests

Migration `0042-repo-context-manifest` adds `manifest` (`TEXT`, nullable) and `manifest_hash` (`TEXT NOT NULL DEFAULT ''`) to `repo_context`, and `RepoContextRow` follows.
`syncRepo()` in `services/repoContext.ts` writes a second digest per repository, the interface manifest, through a `repo_manifest` built-in agent (default sonnet, low effort).
For a backend role: routes, methods, path parameters, and request and response shape names.
For a client role: the API calls it makes and the module they live in.
For a library: its exported surface.
The manifest is keyed by a hash over the route and client files (`scan()` gains those paths per role) and is regenerated only when that hash changes, exactly as the conventions digest is keyed by `conventions_hash`.
Each manifest is capped at 2,500 characters.
The `RepoContextStatus` payload reports whether a manifest exists and when it was written, and the Repositories tab shows it beside the digest status.

### 1d. Siblings in the prompt

`syncedReposBlock()` in `runner/prompts.ts` becomes the sibling block.
For every other repository in the project it emits the role, the checkout path, and, when the same task has a live run on that repository, that run's worktree path.
For a repository the task links or names it also emits the manifest, and the conventions digest only when the stage is not read-only.
The block keeps its 12,000 character budget and its "one line for the rest" rule.
One sentence joins the working rules: the run may read a sibling's worktree and must not write to it; the worktree guard already enforces the second half.

### 1e. Tests

Fixture support for `role`, `consumes`, and `role_source` in `makeRepo`.
Manifest generation tests with `mockClaude` for each role, and a test that an unchanged hash costs no agent turn.
A prompt test asserting the sibling block for a two-repository task names the other run's worktree, its role, and its manifest.
Route tests for the PATCH validation and the portability round trip.

### Exit criterion

A two-repository task run with the Feature workflow produces a web run whose prompt names the backend run's worktree, its role, and the backend's route list.
The four checks are green.

## Phase 2 - Project-scope stages

### 2a. Schema

`StageDef` gains `scope?: 'repo' | 'project'`, absent meaning `repo`, in `packages/shared/src/api.ts`; `stageFields` in `workflow-schema.ts`, the YAML round trip, the stage template registry, and the designer's editor all accept it.
Migration `0043-runs-scope-workspace` adds `scope TEXT NOT NULL DEFAULT 'repo'` and `workspace TEXT` (nullable) to `runs` and makes `repo_id` nullable.
SQLite cannot drop a `NOT NULL` in place, and dropping the table to rebuild it would fire the `ON DELETE CASCADE` of every child table that references `runs(id)`, so the column is swapped instead: renamed aside, re-added without the constraint, copied, and the old one dropped.
Nothing indexes or references `runs.repo_id`, which is what makes `DROP COLUMN` legal; the swap runs only while the column is still `NOT NULL`, so a database that has been through it once is left alone.
A project-scope run has a null `repo_id`, `scope = 'project'`, and a workspace path; a repository-scope run is unchanged.
Update `db/rows.ts`, the `Run` and `BoardRun` payloads (`repo_id: number | null`), and every `run.repo_id` reader in `finalize.ts`, `followups.ts`, `lifecycle.ts`, `prompts.ts`, and `recovery.ts`.

### 2b. The task workspace

`runner/workspace.ts` owns the task workspace: a directory under `WORKTREES_DIR` named `<num>-<slug>-workspace` holding one worktree per repository in the project, each on the task's branch for that repository (`taskBranch()`, the same names `lifecycle.ts` gives a run), created on first use by `openWorkspace(taskId)` and reused after that; `closeWorkspace(taskId)` removes the worktrees and leaves the branches.
A reference repository is listed by its own checkout path and never gets a worktree.
Git allows one worktree per branch, so a task with a lead run has no separate per-repository worktrees: its repository runs work in the workspace's worktrees, and the sequencing in 2d guarantees a project-scope stage and a repository run never hold the same worktree at once.
`services/worktreeGuard.ts` takes a list of roots instead of one worktree: a project-scope stage may write inside any worktree of its own task's workspace and nowhere else, and a repository run keeps its single root.

### 2c. Running a project-scope stage

A project-scope stage runs on the task's lead run: a run row with `scope = 'project'`, a null `repo_id`, and `workspace` set to the task workspace from 2b.
`runner/stage.ts` launches its agent with the workspace as the working directory, every worktree of the workspace as an additional directory (a new `addDirs` option on the driver, passed as `--add-dir`), and a guard settings file whose roots are every worktree of the workspace when the stage's permission mode allows edits.
`runner/prompts.ts` replaces the "own worktree" working rule for such a run with a workspace block: every repository with its role, worktree path, branch, and manifest, and the rule that writes stay inside those worktrees.
The stage result marker may carry `repos`, the names of the repositories that need work; `runStage()` resolves them to ids and returns them on the stage outcome, and the lead writes them to `task_repos`, because the scope stage is where the task's repositories are decided.
A project-scope stage writes its report to `<workspace>/.friday/out/<stage id>.md`; when the stage is done, Friday imports that file as a task doc named after the stage and the task, records the doc on the stage's state, and every later stage of the task, on the lead or on a repository run, receives it through the existing `.friday/docs` staging.

### 2d. Sequencing: the lead and its children

`startTaskForRepos()` keeps its shape for a workflow with no project-scope stage, which behaves exactly as today.
For a workflow with one, it creates the lead run and starts `execute()` on it; repository runs are its children and are created only when the first repository-scope block starts.

`execute()` on the lead walks the workflow in order.
A project-scope stage runs on the lead itself, opening the workspace on first use, with the human gate handled exactly as today.
A repository-scope stage starts a block: the consecutive repository-scope stages from here to the next project-scope stage or the end.
The lead creates a child run for every repository the task now lists (the scope stage's `repos`, else the repositories attached to the task, else the lead fails with a message saying the scope stage named no repository), or reuses the task's existing children, each with the branch and worktree naming of today and a full copy of the workflow's stages, marks its own stages of the block as running "in the repositories", starts `execute()` on each child with the block's end as its stopping point, and returns.
A child walks its block as a repository run does today; at the block's end it either finalizes as today when the block ends the workflow, or records that it reached the next project-scope stage and tells the lead.
When every child of the block has settled, the lead marks the block's stages done with a summary naming the repositories and continues from the next stage; when any child failed or was canceled, the lead fails naming the repository and the stage.

Nothing about this waits in process memory.
The lead stays `running` at the block's first stage while its children run, so `recovery.ts` re-enters it after a restart, finds the block's children still active, and returns without launching them twice; children are reattached exactly as today, and a child whose block ended before the restart is settled at boot.
Cancelling the lead cancels its children; cancelling a child settles the lead as a failure.

At the end of the workflow, the task concludes once: the "last one standing" tail of `finalize.ts` (task to review, the summary comment, follow-ups, learning, the notification) becomes a function the lead calls after its children have finalized, whether the workflow ended on a repository block or on a project-scope stage, in which case the lead finalizes each child first.

### 2e. Web

The run strip shows a project-scope stage as one strip labelled with the stage title and "project" in place of a repository name.
The task page's run view renders the workspace stage's transcript like any other.

### 2f. Tests

Runner tests with `mockClaude` for: a workflow of project, repo, project stages on a three-repository task, the fan-out set following the stage result, a project stage after fan-out waiting for every run, and a project stage on a one-repository project running in a workspace of one.
Guard tests for the widened write boundary.
A migration test for the `runs` rebuild against a database with rows.

### Exit criterion

A workflow of one project-scope audit stage gated on a human, one repository-scope implement stage, and one project-scope verify stage runs end to end on a three-repository test project and produces PRs only for the repositories the audit named.

## Phase 3 - Product tasks

### 3a. No repositories by default

`useNewTaskForm.ts` starts `repoIds` empty; the review step moves Repository out of the compact row and under "More options", with the chips as the only picker, and shows "Runs on X, the project default" when the project has a default and nothing is attached.
`startTask.ts` and `scheduler.ts` share one precedence, in `startTask.ts`: an explicit request, the task's attached repositories, the project's default repository, and otherwise nothing.
With nothing and a workflow whose first stage is repository-scope: a one-repository project runs on that repository, and a multi-repository project is refused with a message that names the cross-repository workflow.
`startPreconditions()` keeps its "the project has a repository at all" rule.

### 3b. The cross-repository workflow

A new built-in seed, `seed-workflows/cross-repo.yaml`, "Cross-repo change": Scope (project, read-only, gate human), Implement (repo, judge check), Test (repo), Verify (project, read-only, judge check), Sync with main (repo).
`workflowSeeds.ts` gains the seed and a `builtin_workflows_migrated_v6` entry that adds it to every project.
A project with more than one repository gets it as `default_workflow_id` when the project's default is still the backfilled Feature; single-repository projects keep theirs.

### 3c. The drafter knows the product

`services/improve.ts` and the task drafter receive the repositories with roles and manifests.
The ticket they write states, in product terms, what the change touches, and sets the workflow to the cross-repository one when more than one role is involved.
They never write repository names into the ticket body.

### 3d. Per-repository default workflow

Optional `default_workflow_id` on `repos`, a migration, `db/rows.ts`, and a picker on the Repositories tab.
The fan-out uses it for a repository's run when set and the task's workflow has no repository-scope stages after the scope stage; otherwise the task's workflow applies.
This item is behind the open decision above and can be dropped without affecting the rest.

### 3e. Language on the board and the ticket

Audit the strings on the board card, the task header, the run strip, the review panel, the merge panel, and the multi-repository confirmation.
Repository names appear as secondary detail on strips and PR rows and nowhere in a sentence a person has to read to act.

### Exit criterion

The example task, typed as one sentence with no repository chosen, runs to a gated audit, is approved, fans out to web and mobile only, and lands in Review with two linked PRs.

## Phase 4 - Ordering and the cross-repository verify

### 4a. Dependency order in the fan-out

The fan-out sorts the named repositories by the `consumes` edges: a repository starts after every repository it consumes has finished its fan-out stages or was not named.
A waiting fan-out run shows "waiting on <repository>" on its strip, using the waiting-on-sibling visual the board already has.

### 4b. The verify loop

The project-scope verify stage's judge check can send a specific repository's implement stage around again.
`runner/checks.ts` findings gain an optional `repo` name, and the runner reopens that fan-out run at its implement stage with the judge's findings as its next brief.
The loop obeys the existing `rounds`, `onExhausted`, and `escalate` rules.

### 4c. Linked review

`finalize.ts` writes the PR set and the merge order into every PR body and into the run summary.
The Merge All panel merges in that order.

### Exit criterion

On a project where web consumes backend, a task that changes both starts the backend first, the web run waits and then proceeds, and a deliberately mismatched shape in the web run is caught by the verify stage and sent back once.

## Phase 5 - Umbrella tasks

### 5a. One model for breaking work down

A task with children is an umbrella: `startTask()` refuses it, its status is derived from its children, and it closes when the last child closes.
The whiteboard batch route creates the parent first and every row under it, with the dependency edges between the children as today.
"Add subtask" on the overview creates a child under the same rules, with an optional depends-on picker.
An imported parent with children becomes an umbrella on import; an imported parent without children stays an ordinary task.

### 5b. The umbrella on the board

An umbrella card shows aggregate progress and expands to its children.
Its task page holds the plan or audit that produced the children and the linked PR set across them.

### 5c. Composition with product tasks

A project-scope stage may emit `subtasks` in its result: a list of child tickets by feature.
The runner creates them under the task, which becomes an umbrella, and each child is itself a product task that scopes and fans out on its own.
This is the path for an audit that finds too many gaps for one change.

### Exit criterion

A whiteboard breakdown produces one umbrella card whose children move through the board with their dependencies honoured and whose card closes when the last child does.

## Risks

- **Scope mistakes.**
  With no repositories attached, a poor audit wastes a run.
  The human gate catches it before implementation, and the manifests make the audit's job mostly lookup rather than exploration.
- **Workspace cost.**
  A workspace holds one worktree per repository in the project, whether or not the task will touch it.
  Worktrees are cheap, but a project with many large repositories should be measured in Phase 2 before the default is settled.
- **Manifest drift.**
  A stale manifest misleads every run.
  The hash regenerates it on change, and the scope stage reads the real files for anything it intends to act on.
- **Prompt budget.**
  The memory program cut the sibling block from 7,500 characters to one line for most runs.
  The manifests must not undo that: they appear only for repositories the task links or names, and `context_chars` is the number to watch.
- **The `runs` rebuild.**
  The first table-rebuild migration in the codebase, on the runner's central table.
  It is tested against a populated database, and the live instance's `friday.db` is backed up before it runs there, as for every migration so far.
- **Recovery.**
  `runner/recovery.ts` reattaches runs by row; a project-scope run with a null `repo_id` must be recovered like any other, and the sequencing state between fan-out and the next project stage lives in the database, not in process memory.
- **The retired parallel-stage model.**
  Fan-out looks like parallel stages from the outside.
  Keep it in the runner and keep the workflow shape linear so the designer, the seeds, and the docs stay honest.

## Status

Update this section as steps land.

- 2026-09-06: plan re-based on `main` at af10c1f; worktree created.
- 2026-09-06: Phase 1 landed as four commits (foundation 5d8e336, 1a 0aec070, 1b and 1c c5847b7, 1d 7b9349f), full gate green.
  Left for later from Phase 1: the Repositories tab does not yet show whether a manifest exists (the payload carries `manifest_at`).
- 2026-09-06: Phase 2a landed (fdf4fb1): the stage scope field end to end, and the `runs` column swap with its migration test.
  The workflow editor file is far past the 400-line rule and predates this work; splitting it is a separate cleanup.
- 2026-09-06: Phase 2b landed: `runner/workspace.ts` and the multi-root guard.
- 2026-09-06: Phase 2c, 2d and 2e landed as three commits: the project-scope stage launcher, prompt blocks and report import; the lead-and-children sequencing in `runner/lead.ts` with `concludeTask()` factored out of finalize and recovery reattaching children before their lead; the web strip, run picker and manifest status.
  Gate green at 993 server and 700 web tests.
  The lead model is covered by runner tests with the fake agent; an end-to-end pass on a sandbox instance with a three-repository project is still owed before Phase 2 is called done, and is best taken once Phase 3 gives the flow its front door.
  `lifecycle.ts` sits at about 500 lines after the split and `stage.ts` near 800; both predate this work and are a separate cleanup.
- 2026-09-06: Phase 3a, 3b, 3c and 3e landed as four commits; gate green at 1012 server and 704 web tests.
  3d, the per-repository default workflow, is deliberately not built: it stays an open decision, and nothing in the flow needs it.
  The v6 seeds migration adds "Cross-repo change" to every project on the next boot and switches the default of multi-repository projects whose default was the backfilled Feature.
- 2026-09-06: Phase 4 landed as four commits: dependency-ordered fan-out in waves, the verify retarget loop in `runner/retarget.ts`, linked pull requests with a merge order, and Merge all reviving the pull request's own repository worktree.
  Phase 5a and 5b landed as two commits: status triggers in migration 0044, the umbrella on the board and the task page, dependencies on subtask creation, and the breakdown naming its umbrella.
  Gate green at 1051 server and 729 web tests.
  Known gaps recorded here rather than fixed: a follow-up on a multi-repository task still picks the task's newest run because the follow-up request carries no repository; the umbrella card renders in the plan columns only, so a running or reviewing umbrella shows as a plain row there.
- 2026-09-06: Phase 5c landed (`runner/leadSpawn.ts`: a scope stage's `subtasks` become child tickets with dependencies and the lead concludes), and the umbrella card now covers the console, review and done zones, which closes that gap.
  Gate green at 1055 server and 734 web tests.
  Every phase of this plan is now code complete; 3d stays unbuilt by decision.
  Files over the 400-line rule that this program touched but did not split, for a separate cleanup: `pages/board/Board.tsx` (about 740 lines), `runner/lifecycle.ts` (about 520), `runner/stage.ts` (about 850), `pages/WorkflowEditor.tsx` (about 1,380).
  The sandbox end-to-end pass of the whole flow is running against this tree; its findings and fixes are recorded below when it lands.
- 2026-09-06: the sandbox end-to-end pass ran in a real browser against a second instance with three throwaway repositories and a scripted stand-in agent, and every step of "The flow we want" held: project creation with the three repositories and the cross-repository default, proposed roles and manifests after Sync repos, a ticket drafted in product terms with no repository chosen, one project strip on the scope stage, the human gate with the audit as a ticket document, fan-out to web and mobile only, the verify stage, and review with three runs labelled by repository and whole project and a real commit on each task branch.
- 2026-09-09: the run console groups a lead and its children under one card per task (`board/LeadCard.tsx`, fed by `BoardData.leads` from `runner/leadBoard.ts`): the header carries the task and the lead's state in words, and one row per repository shows it running, waiting on a sibling, at a gate, done with its pull request, or left out as "No changes needed"; the active count and the running badge count agents at work, so a parked lead no longer reads as a second task with the same number.
  It found one real bug that predates this program: `optionalId` carries a default of null, so wrapping it in `.optional()` made an absent key read as null under zod 4, and a partial PATCH cleared a task's assignee, workflow and repositories, or one project default when the other was set.
  Fixed with a patch-safe id schema and regression tests.
  Polish from the screenshots, fixed: a parked lead counted as a running agent and showed a stale gate question; a child's copy of a project-scope stage stayed pending; the Repositories tab's header sentence predated product tasks; the New project dialog flashed its empty state while closing.
  Left as is: the GitHub panels on the Repositories tab can spin without end on a machine with no route to api.github.com, because the token-bearing GitHub calls carry no timeout; that is outside this program.
  The plan is complete at this commit: every step is its own commit on `friday/product-tasks` on top of `main` at af10c1f, nothing pushed, no pull request opened.
