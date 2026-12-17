<!-- friday-map covers=packages/server/src/workflow-schema.ts,packages/server/src/services/tasks.ts,packages/server/src/services/startTask.ts,packages/server/src/services/workflowSeeds.ts,packages/server/src/services/workflowDraft.ts,packages/server/src/services/stagePresets.ts,packages/server/src/services/scheduler.ts,packages/server/src/services/bulkMerge.ts,packages/server/src/services/repos.ts,packages/server/src/services/dynamicWorkflow.ts,packages/server/src/services/modelLadder.ts,packages/server/src/services/effortLevel.ts,packages/server/src/services/models.ts,packages/server/src/services/comments.ts,packages/server/src/services/taskUpdates.ts,packages/server/src/services/spec.ts,packages/server/src/services/dashboard.ts,packages/server/seed-workflows/ synced=44e4d990d4dbc82a5022d6ddd6a0959f5de924d1 -->
# Server: tasks and workflows

This is the task and workflow domain model: what a task is, what a workflow's stages say, which repositories a task runs on, and what starts it. Its lifecycle: a task is created (with a spec and, usually, a workflow), moves through backlog/ready/running/review/done as `services/runner/` drives its runs, and its board/dashboard views are read back out of the same rows.

## Files

- `tasks.ts` - task domain helpers: `taskRepos`/`setTaskRepos`, `resolveWorkflowId`, `resolveRepoId`, `taskPublic`, `taskNumberMap`/`taskNumber`/`displayId`/`taskIdByNumber`, `createTask()` (including umbrella/subtask rules and `depends_on` edges).
- `startTask.ts` - `resolveStartRepos()`, the one place a task's starting repositories are resolved (explicit request, then `task_repos`, then the project default, then the project's one non-reference repository); `startPreconditions()`; `startTask()`.
- `workflow-schema.ts` - the `zod` schema for a `StageDef`/`WorkflowDef` (`gate`, `scope`, `rung`/`model`, `extends`), `stageFields`, `workflowFromYaml`; resolves `extends` against `stagePresets.ts` before validation.
- `stagePresets.ts` - `plan`, `implement`, `verify`, `investigate` as full stage definitions minus `id`/`title`, that a workflow stage can `extends:` and layer its own prompt onto.
- `workflowSeeds.ts` - `seedBuiltinWorkflows`, `migrateBuiltinWorkflows()` (renames/retires builtin rows onto the four current seeds: Feature, Fix, Quick, Investigate), `defaultWorkflowFor(projectId)`.
- `workflowDraft.ts` - the workflow designer and stage-instruction-writer built-in agents: turning a person's description into a `WorkflowDef` or a single stage's prompt.
- `dynamicWorkflow.ts` - the synthesized one-stage `WorkflowDef` a task with no `workflow_id` runs on ("Dynamic (no workflow)").
- `scheduler.ts` - the pull system: when a project's auto-run is on, `startTask` is called on the topmost Ready task whenever a concurrency slot frees; triggered on Ready-entry, run-settle, auto-run toggle, and a slow safety sweep.
- `bulkMerge.ts` - Merge All: merges a task's PRs one at a time in `services/repos.ts`'s merge order, resolving conflicts in the right repository's own worktree.
- `repos.ts` - `repoPublic()`, `setRepoRole()` (validates and writes a person's edit to `role`/`consumes`, marking `role_source = 'set'`), `mergeOrder(projectId, repoIds)`, `taskPrs()`; also the sidebar status row's backing: `repoHeads(projectId)` (each repo's branch/dirty flag read live from git via `gitops`, default repo leading), `checkoutBranch()` (switch a working copy, admin-only), `syncRepo()`/`syncForUser()` (clone-or-pull, with the calling user's own GitHub credentials for an included repo, none needed for one added by path). `routes/repos.ts` (`server-http.md`) is the router these are called through: `GET .../repo-heads`, `POST .../repos/:repoId/checkout`, `POST .../repos/:repoId/sync`.
- `modelLadder.ts` - the per-project think/build/mechanical rung settings a stage's `rung` resolves against.
- `effortLevel.ts` - `asEffortLevel()`, narrowing a task's `effort_level` column.
- `models.ts` - the Claude model registry read from Anthropic's `/v1/models`, cached in settings.
- `comments.ts` - `addComment()`, shared by the comment route and the task composer's "ask"/"note" modes; files a comment, optionally as a ticket update, and hands an "@friday ..." address to `discussion.ts`.
- `taskUpdates.ts` - the `task_updates` table (a change asked for after the spec was written); `addUpdate()`, sourced `manual`/`run_message`/`intervention`/`followup`; folding into the spec is a human act, never automatic.
- `spec.ts` - the only writer of `tasks.title`/`tasks.description`; `record()`/`recordCreated()` version every change into `task_spec_versions`.
- `dashboard.ts` - assembles the `DashboardPayload` (health, stats, activity, failures, review items) the Dashboard page reads.
- `seed-workflows/` (`packages/server/seed-workflows/*.yaml`) - the builtin workflow definitions (`feature.yaml`, `fix.yaml`, `quick.yaml`, `investigate.yaml`, and `video.yaml` - a human-gated storyboard stage then a produce-and-render stage, `target: video`, see `server-autopilot-media.md`) `workflowSeeds.ts` seeds into every project; `investigate.yaml`'s Report stage prompt is what tells the agent it may end a report with a `proposed_task` (task #140, see `server-runner.md`'s `proposedFollowUp.ts`).

## How it fits

Called by `routes/tasks.ts`, `routes/workflows.ts`, `routes/projects.ts`, the assistant's `start_task` action, and `services/scheduler.ts`'s own sweep.
Calls into `services/runner/` to actually execute a started task, `services/repoContext.ts` for role/manifest data, and `db/` for `tasks`, `repos`, `workflows`, `task_deps`, `task_repos`, `task_spec_versions`, `task_updates`, `comments`.
Owns `tasks`, `workflows`, `repos`, `task_repos`, `task_deps`, `task_spec_versions`, `task_updates`, `comments`; emits `state` scoped by `project_id`/`task_id` after nearly every write here.

## Rules

- A task with children (an umbrella) is never started directly and its status is never set directly - three DB triggers (`0044-umbrella-status-triggers`) recompute it from its children; `tasks.ts`'s `createTask()` refuses nesting an umbrella under an umbrella.
- `resolveStartRepos()` in `startTask.ts` is the one precedence for a task's repositories - do not re-derive it elsewhere; `services/scheduler.ts` calls it directly rather than keeping a second copy.
- A payload type (a workflow shape, a task shape) is declared once in `@friday/shared`, not redeclared here - see `shared-types.md`.
- `spec.ts` is the only writer of `tasks.title`/`tasks.description`; do not update those columns from another service without going through `record()`/`recordCreated()`, or the version history goes stale.
- A stage's `scope: 'auto'` is resolved exactly once, when the run's workflow definition is written (`runner/lifecycle.ts`'s `execute()`): `'project'` when the project has more than one non-reference repository, dropped (read as `'repo'`) otherwise - nothing downstream ever sees `'auto'`.
