# Portability Plan

Import and export move work between Friday instances: one task as a file, or a whole project as a file.
The current implementation (`packages/server/src/services/portability.ts`, `packages/server/src/routes/portability.ts`, `packages/web/src/components/Portability.tsx`) has the right principles and a set of gaps that corrupt data on the receiving side or make a project migration unusable.
This plan fixes the gaps in dependency order, foundation first, so every step leaves the tree green and no step mixes a missing foundation with the feature that needs it.

Each phase has an exit criterion.
A phase is not done until its criterion holds.
Sub-agents implement the steps; they never commit, never run `git stash`, `git checkout`, `git reset`, or `git clean`, and never restart the live instance on port 4520.
The session verifies with `npm run typecheck`, `npm run lint`, `npm run format:check`, and `npm test`, then commits one step at a time.

## Decisions already made

- The format stays a single self-describing JSON file, ids never cross instances, repos and workflows are re-mapped by name, and nothing secret travels.
  Nothing in this plan changes those rules.
- A project export carries only the project's own memory tier.
  The `global` and `system` tiers live under the instance-wide memory directory (`memory.memoryDir`), belong to the machine and not to a project, and an import that wrote them would overwrite the receiving machine's judgement with the sender's.
  An import ignores those two keys if an older bundle still carries them.
- An import is one transaction.
  A half-imported task, or an empty project whose name is now taken, is worse than a clear failure.
  Blobs written to the content-addressed attachment store and memory files written to disk are not rolled back; both are idempotent to write again and harmless if orphaned.
- Terminal tasks keep their status.
  A `done` task has no live branch to lie about, so it arrives as `done`.
  Every other status (`ready`, `running`, `waiting`, `review`) arrives as `backlog`, because its branch, worktree, and pull request belong to the instance it came from.
- Imported comments keep their timestamps, their kind, and their author's name.
  `comments` gains a nullable `author_name` column, filled only for imported comments whose author has no user row here.
  The comment listing reads `COALESCE(u.name, c.author_name)` so the web renders an imported comment the same as a local one.
  Imported plans stay comments rather than becoming `questions` rows: they are history, not something a run here is waiting on.
- Every export carries an `origin` block: the exporting instance's id, the source task or project id, and the export time.
  The instance id is a setting (`instance_id`), a UUID minted on first use.
  Imported tasks record `origin` as a text column so a preview can say "this task was already imported as FRI-42" and offer to skip.
- The format tag becomes `friday.task/<major>.<minor>` and `friday.project/<major>.<minor>`.
  A reader accepts any bundle with the same major and ignores the minor, because every reader already treats a missing field as empty.
  A bundle with a different major is refused with a message that names both versions.
  `friday.task/1` with no minor reads as `1.0`.
- A file is uploaded once.
  The browser sends the file as the raw request body to a staging endpoint, the server parses it once, keeps it under `DATA_DIR/imports/<token>.json` for fifteen minutes, and preview and confirm both refer to the token.
  This removes the double 100 MB upload, the second server-side parse, and the browser-side `JSON.parse` of the whole file.
- Import results are shown in a dialog, not a toast.
  A results payload lists what was created, what was skipped and why, and links to the new task or project.
- Cloning repos at import time, multi-select export from the board, and background progress for very large imports are follow-ups (phase 4).
  They are recorded here so the design above leaves room for them, and they are not part of this pass unless every earlier phase has landed.

## Phase 0 - Foundations

No behaviour change.
Exit criterion: the four checks pass, every existing portability test still passes unchanged in intent, and the service file is under 400 lines per module.

### 0a. A transaction helper

File: `packages/server/src/db/helpers.ts`, exported through `packages/server/src/db.ts`.

```ts
export function transaction<T>(fn: () => T): T
```

`BEGIN` on entry, `COMMIT` on return, `ROLLBACK` on throw, and the error is rethrown.
Nested calls join the outer transaction rather than starting a second one, tracked by a depth counter, so `importProject` can wrap `importTask` without either knowing about the other.
Test in `packages/server/src/db/helpers.test.ts`: a throw inside rolls back an insert, a nested call joins rather than nests, and a return value passes through.

### 0b. Split the service and share the payload types

`packages/server/src/services/portability.ts` becomes a thin barrel over `packages/server/src/services/portability/`:

- `bundle.ts`: `FORMAT`, `PROJECT_FORMAT`, `isRecord`, `str`, the envelope schemas, and every other helper both sides use.
- `attachments.ts`: `exportAttachments` and `importAttachments`, task owner only (the `plan_session` branch is dead and goes).
- `task.ts`: `exportTask`, `describeTaskImport`, `suggestMapping`, `importTask`.
- `project.ts`: `exportProject`, `describeProjectImport`, `importProject`.
- `index.ts`: re-exports the public surface.

The test file splits the same way: `portability/task.test.ts` and `portability/project.test.ts`, with shared setup in the fixtures file where it is not there already.
Sub-modules import each other directly and never import the barrel, following `services/runner/`.

The preview and result shapes move to `packages/shared/src/api.ts` as `TaskImportPreview`, `TaskImportSuggestion`, `TaskImportResult`, `ProjectImportPreview`, and `ProjectImportResult`.
The route's `res.json` calls and the web component use those types; the local `TaskSummary` and `ProjectSummary` interfaces in `Portability.tsx` go.
`ProjectImportPreview` includes the `docs` count the server already sends and the web currently drops.

## Phase 1 - Correctness

Exit criterion: a project exported from one test database and imported into another arrives with every repo of every task, its dependency edges, its terminal statuses, its comment authors and timestamps, its referenced documents, and none of the instance-wide memory.

### 1a. What a task carries (`task.ts`)

- Export every repo of a task, not the first: `task.repos: [{ name, full_name }]`, and keep writing `task.repo` (the first) so a `1.0` reader still resolves something.
  The import mapping becomes `repos: Array<{ name: string; repo_id: number | null }>`; `suggestMapping` returns one suggestion per exported repo name; the confirm dialog shows one select per exported repo.
- Export subtasks through the same exporter as the parent (labels, attachments, spec versions, updates, comments, plans) rather than the four-field shape.
  Import them recursively with `parent_id` set.
- Terminal statuses keep: `done` arrives as `done`, everything else as `backlog`.
  Subtasks follow the same rule.
- Export the documents a task references: run `docs.findRefs` over the description, every spec version, every update, and every comment, and carry each referenced doc under `docs: [{ slug, title, description, filename, media_type, data_base64 }]`.
  On import, create any doc whose slug the target project does not have; a slug that exists is left alone and noted.
  The preview lists the slugs that will be created and the ones that already exist.
- Every task in a bundle carries `key` (the source task id as a string) and `depends_on: [{ key, reason }]`.
  A single-task import ignores `depends_on` and notes it; the project import resolves keys after every task is in.
- `importTask` runs inside `transaction`.

### 1b. What a project carries (`project.ts`)

- Memory: export `memory.listFiles('project', project)` only, under `memory: { project: [...] }`.
  Import writes only the `project` key and ignores any other.
- Settings: export and import `auto_approve_plans`, `verification`, `mcp`, and `default_repo` by repo name.
  `root_path` and `github_account` stay behind, as now.
- Dependency edges: after every task is imported, insert `task_deps` for each `depends_on` whose key resolved.
  An edge to a task that failed to import is noted, not inserted.
- `importProject` runs inside `transaction`, which makes the nested `importTask` transactions join it.
- Lessons keep their `created_at` when the bundle carries one.

### 1c. Comment fidelity (`comments` and `task.ts`)

- Migration: `ALTER TABLE comments ADD COLUMN author_name TEXT` with a new, never-reused id in `MIGRATIONS`; `rows.ts` and the drift test updated.
- Export keeps `kind`, `author`, `body`, `created_at` as now.
- Import writes the original `created_at`, the original `kind` (`user`, `friday`, or `assistant`, anything else reads as `friday`), `user_id: null`, and `author_name` for `user` comments.
  The `**Author**, imported:` prefix goes.
- Imported plans are `friday` comments with the plan's original `created_at`, and a `**Imported plan** (stage "...")` heading as now.
- The comment listing (wherever `comments` is joined to `users` for the task detail) selects `COALESCE(u.name, c.author_name) AS user_name` so the web needs no change to render the name.
  `Comment.user_name` in `shared/src/api.ts` already allows it.

## Phase 2 - Flow

Exit criterion: a file is uploaded once, a re-import is detected before anything is written, a bundle with the wrong major version is refused with a clear message, and the result of an import is readable in a dialog with links.

### 2a. Format version, origin, and re-import detection (server)

- `bundle.ts` gains `parseFormat(tag)` returning `{ family, major, minor }`, and the envelope check accepts the same major.
  Writers emit `friday.task/1.1` and `friday.project/1.1`.
  A different major is refused with `this file is a friday.task/2 export; this Friday reads friday.task/1`.
- `instanceId()` in `bundle.ts`: `getSetting('instance_id')`, minted with `crypto.randomUUID()` and stored on first call.
- Every export carries `origin: { instance: string, id: number, exported_at: string }`.
- Migration: `ALTER TABLE tasks ADD COLUMN origin TEXT` (new id), `rows.ts` updated.
  `importTask` stores `origin` as `<instance>:<id>` when the bundle has one.
- `describeTaskImport(projectId, payload)` gains `already_imported: { task_id: number; display: string } | null`, found by `origin` within the target project.
  `importTask` accepts `{ skip_if_imported?: boolean }` and returns `{ skipped: true, task_id }` for a match.
  The project import passes the choice through per bundle and counts skipped tasks in its result.

### 2b. Upload once (server)

Routes in `routes/portability.ts`:

- `POST /api/imports`: raw body (`express.raw({ type: 'application/json', limit: '110mb' })`), parsed once, written to `DATA_DIR/imports/<token>.json`, token a UUID.
  Responds `{ token, kind: 'task' | 'project', summary }` where `summary` is the kind's preview.
  Requires a signed-in user; the project-scoped preview below adds the membership check.
- `GET /api/projects/:id/tasks/import/preview?token=`: `{ summary, suggested }` for a staged task bundle.
- `POST /api/projects/:id/tasks/import`: `{ token, repos, workflow_id, skip_if_imported }`.
- `POST /api/projects/import`: `{ token, name, root_path }`.
- Staged files expire after fifteen minutes; `ensureDirs` creates the folder and boot sweeps stale files.
  A missing or expired token is a 410 with `that upload has expired; choose the file again`.
- The old payload-in-body routes are removed, not kept alongside.

A `services/portability/staging.ts` owns the folder, the token, the expiry, and the read.

### 2c. Results dialog and the new upload flow (web)

- `Portability.tsx` is split into `components/portability/` with `ExportTaskButton.tsx`, `ImportTaskButton.tsx`, `ExportProjectButton.tsx`, `ImportProjectButton.tsx`, `ImportResult.tsx`, `upload.ts`, and a barrel at the old path.
- `upload.ts` sends the `File` as the request body with `Content-Type: application/json` and returns the staged token and summary.
  No browser-side `JSON.parse`.
- The task confirm dialog shows one repo select per exported repo, the workflow select, the referenced docs that will be created, and, when `already_imported` is set, the existing task's display id with a `Skip` and an `Import anyway` choice.
- `ImportResult.tsx` shows the counts, every note with its level, and a link to the task (opens the task) or the project settings.
- `toastError` is used in every catch; the hand-rolled error toasts go.
- Project export gains a task filter: all, open only, done only, none (`?tasks=all|open|done|none`), replacing the `tasks=0|1` flag.

### 2d. Web tests

`components/portability/Portability.test.tsx` covers: upload then confirm for a task; an already-imported task offered a skip; a project import with a name conflict shown as an error; a result dialog with notes and a link; an invalid file refused with the server's message.
All interaction through `userEvent`.

## Phase 3 - Hygiene and documentation

Exit criterion: `docs/architecture.md` describes portability; no lint warning was added; every portability module is under 400 lines.

- `docs/architecture.md` gains a short section on portability: the bundle format, the staging endpoint, the origin key, and the module layout.
- The route no longer does its own project name lookup for the filename; `exportProject` returns `{ payload, filename }`.
- Any lint warning introduced by phases 0 to 2 is removed.

## Phase 4 - Follow-ups (not in this pass)

- Clone at import: when a bundle repo carries a `clone_url`, offer a per-repo "clone now" checkbox and a target folder in the project import dialog.
- Multi-select export from the board: pick several tickets and export them as one `friday.tasks/1` bundle.
- Background imports with progress over the live event channel for bundles near the size limit.
- Parsing very large bundles off the main thread.

## Status

Update this section as steps land.

- 2026-09-05: plan written on branch `friday/portability` in worktree `C:/Users/Jwal/Desktop/Friday-portability`.
- 2026-09-05: phase 0 landed (transaction helper; service split into `portability/`; shared payload types).
- 2026-09-05: phase 1 landed (every repo, subtasks whole, referenced docs, dependency keys and edges, done stays done, project-tier memory only, settings carried, comment fidelity with `comments.author_name`, one transaction per import).
  The web component was split into `components/portability/` in 1a because the multi-repo dialog pushed it past 400 lines; 2c builds on that folder.
- 2026-09-06: phases 2 and 3 landed (format `1.1` with same-major acceptance, origin block and re-import skip, upload once to a staging token bound to its uploader, one file per dialog, results dialog, task filter on project export, web tests, architecture section).
  An end-to-end pass in a browser against a second instance on port 4620 found three more things, all fixed: the results dialog said nothing on a plain success, a project import noted "document already exists" once per task because task bundles re-carry the project's docs (`import_docs: false` from the project import), and the project dialog pre-filled a name already taken here (`name_taken` in the preview).
  Nothing pushed, no PR opened. Phase 4 is untouched.
