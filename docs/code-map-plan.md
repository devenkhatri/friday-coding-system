# Friday code map plan: a committed map of every repository, kept fresh by the PR that changes the code

An ordered plan, agreed with Jwal on 2026-09-16.
An agent starting a task today has one way to learn a repository: read it.
Friday's own `docs/architecture.md` is 574 lines and changes only when someone remembers to edit it in a PR, and most repositories Friday runs have nothing like it at all.
"Refresh repo memory" (`services/repoContext/`) digests a repository's CLAUDE.md into project memory and writes an interface manifest, but neither describes how the code itself is laid out.

This plan gives every repository a code map: a small folder of markdown files, committed with the code, that says what each area is, where it lives, and how it fits together.
The map is refreshed by the same PR that changes the code, caught up after a merge Friday did not make, and handed to every stage agent so it opens two or three files instead of exploring the tree.

## Decisions

Jwal delegated these on 2026-09-16 and the session decided them.

1. The map lives in the repository at `docs/map/`, committed like any other file.
   It describes committed code, so it travels with clones, shows its drift in git history, and is reviewed in the same PR as the change it documents.
   Friday's data directory holds nothing of it beyond a status row.
2. One index plus one file per area.
   `docs/map/README.md` is the index: what the repository is, the folder tree with one line per folder, and a table of areas naming the file to open for each.
   Each area file is about 30 to 150 lines of dense bullets about one part of the code: its purpose, the files that matter and what each does, the data it owns, how it is called, and the rules an agent must follow there.
   The first draft of this plan asked for 100 to 200 lines; the generated map for Friday itself (below) showed that a 40-line file of long bullets says as much as a wrapped 120-line one, so the number was corrected rather than the files padded.
3. Every map file starts with a one-line header comment that makes staleness computable.
   `<!-- friday-map covers=packages/server/src/services/runner/,packages/server/src/services/runner.ts synced=2aeed3f -->` on an area file, `<!-- friday-map index synced=2aeed3f -->` on the index.
   `covers` is a comma-separated list of path prefixes, a folder when it ends in `/` and a single file otherwise; there are no globs, so the server needs no matching library and a reader needs no guessing.
   A test file counts as covered by the file it tests, so `stage.stream.test.ts` falls under an exact `stage.ts` prefix; the first generated map named source files one by one and would otherwise have left every test uncovered.
   `synced` is the commit the file was last checked against.
   An area file is stale when any path changed since its `synced` commit falls under one of its prefixes.
   The index is stale when any area is stale, or when a file was added or deleted anywhere the map does not cover.
4. The PR refreshes its own map.
   After the last stage and after the branch is brought up to date with its base, and before the branch is published, the runner computes which map files the branch's own changes make stale and starts one edit-only agent for exactly those files.
   The existing publish step commits the result, so the PR carries its map update and main is never stale for work Friday did.
   A run whose diff touches no covered path costs nothing here, the same rule the base-branch sync already follows.
5. A merge Friday did not make is caught up on the base branch.
   When a PR is seen merged, the sweep and Merge All both settle through one function, which now also checks the base branch's map.
   If anything is stale, a docs-only commit is made on a throwaway worktree of the base branch and pushed straight to it.
   When the push is refused, the repository's status shows the map as stale and a note goes on the task's timeline; nothing retries on its own.
6. The map agent can only change `docs/map/`.
   It runs with edits accepted, and afterwards the server reverts every change outside that folder and drops any untracked file elsewhere before stamping the headers.
   The guarantee lives in Friday, not in a permission rule the CLI may or may not honour.
7. The server stamps `synced`, never the agent.
   The agent writes or keeps the `covers` list; the server rewrites the header of every file it handed to the agent with the commit it just checked against, whether or not the agent's own edits touched that file.
   A file the agent forgot to touch used to keep its old commit and stay stale "honestly" - in practice this meant an agent that correctly decided a stale file's text needed no change left it stale forever, since nothing ever un-stales a file whose content is already right; round three (below) found this on Friday's own repository and corrected it.
   Files never handed to the agent - not named stale, not the index - are untouched, exactly as before.
8. Agents read the map from the worktree; nothing is staged or inlined beyond the index.
   The stage prompt gains one `## Code map` section: the index body, capped, and one line per area file with its path, title and covers, so the agent opens what it needs with the Read tool.
   A stage whose `memory.categories` is explicitly empty gets no map, matching how it already opts out of memory and lessons.
9. Generation and refresh are one built-in agent, `code_map`, with a model and effort choice in Settings like every other housekeeping call.
   Bootstrap reads the repository and any existing architecture document and writes the whole folder; refresh reads the diff and the stale files and rewrites only those.
10. The map is opt-in by presence.
    A repository with no `docs/map/README.md` gets no refresh, no catch-up and no prompt section; the Repositories tab offers to generate one.
11. Friday's own map is generated by the real generator as the last step, so the feature is used before it is merged.
    `docs/architecture.md` then keeps only what is not structural (the boot sequence, testing, conventions) and points at the map for the rest, and `CLAUDE.md` tells agents to read the index first.

## The map

### The index, `docs/map/README.md`

```markdown
<!-- friday-map index synced=2aeed3f -->
# Friday

Two sentences on what the product is and the stack it runs on.

## Folders

- `packages/server/` - the Express server, SQLite, the runner that drives Claude Code
- `packages/web/` - the React app (Vite, TanStack Query, Tailwind)
- `packages/shared/` - the API and event types both sides import
- `packages/desktop/` - the Electron shell around the server
- `docs/` - the plans this codebase was built from, and this map

## Areas

| Area | File | What it covers |
|---|---|---|
| Server: boot, routes and validation | `server-http.md` | how a request enters and is validated |
| Server: database and migrations | `server-db.md` | schema, migrations, rows, the drift test |
| Server: the runner | `server-runner.md` | how a task becomes stages, worktrees, PRs |
...
```

The index stays under about 80 lines.
It is the only part of the map that reaches a prompt whole.

### An area file, `docs/map/server-runner.md`

```markdown
<!-- friday-map covers=packages/server/src/services/runner/,packages/server/src/services/runner.ts synced=2aeed3f -->
# Server: the runner

One paragraph: what the runner is for and its one-sentence lifecycle.

## Files

- `runner/lifecycle.ts` - creates the run row, the branch and the worktree; `startRun`, `resumeRun`
- `runner/stage.ts` - runs one stage's Claude session and records its events
...

## How it fits

Who calls it, what it calls, which tables it owns, which events it emits.

## Rules

The three or four things an agent must not get wrong here, with the file that enforces each.
```

## Contract

### Header

`packages/server/src/services/codeMap/format.ts` owns the header.

- `MAP_DIR = 'docs/map'`, `INDEX_FILE = 'README.md'`.
- `parseHeader(text)` returns `{ index: boolean; covers: string[]; synced: string | null } | null`; the comment must be the first non-blank line.
- `stampHeader(text, synced)` rewrites the header's `synced` and returns the text; a file with no header gets one with an empty `covers`.
- `readMap(root)` lists `docs/map/*.md` and returns `{ index: MapFile | null; areas: MapFile[] }` where `MapFile` is `{ file: string; title: string; description: string; covers: string[]; synced: string | null; body: string }`; `title` is the first `#` heading, `description` the first non-heading paragraph's first line, capped at 160 characters.

### Staleness

`packages/server/src/services/codeMap/stale.ts`.

- `covered(covers, path)`: a prefix ending in `/` matches when the path starts with it; any other prefix matches only the exact path.
- `staleness(map, changes)` where `changes` is `{ path: string; added: boolean; deleted: boolean }[]`, returns `{ stale: MapFile[]; uncovered: string[]; indexStale: boolean }`.
- `changesSince(dir, fromRef)` runs `git diff --name-status fromRef..HEAD` plus the working tree's own changes, and returns the list above; an unknown `fromRef` returns `null`, which callers treat as "everything is stale".

### The agent

`packages/server/src/services/codeMap/agent.ts`, through `runAs('code_map')`.

- `bootstrap(dir, repo)` prompts the agent to read the tree, `CLAUDE.md`, `AGENTS.md`, `docs/architecture.md` and any `README.md`, then write the index and between four and twelve area files with the header rule above and `synced=pending`.
- `refresh(dir, stale, uncovered, diff)` prompts the agent to rewrite only the named files given the diff summary, to extend `covers` when a new folder belongs to an existing area, and to add a new area file plus an index row when `uncovered` paths belong nowhere.
- Both run with `permissionMode: 'acceptEdits'`, `allowedTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write']`, the model and effort from Settings, twelve minutes and sixty turns at most, and the event file under `RUNS_DIR`.
- `confine(dir)` runs after either: `git status --porcelain`, `git checkout --` every modified or deleted path outside `docs/map/`, and removes every untracked path outside it; it returns the list of map files that changed.
- `stamp(dir, files, sha)` rewrites the header of each named file with the given commit.

### Sync

`packages/server/src/services/codeMap/sync.ts`.

- `refreshForRun(run, repo, noteLines)`: in the run's worktree, `changesSince(worktree, mergeBase(base, HEAD))`; when nothing is stale it returns; otherwise runs `refresh`, `confine`, `stamp` with the worktree's HEAD, pushes one line onto `noteLines` naming the files refreshed, and records the cost on the run.
  It never throws into the run; a failure is a note.
- `syncBase(repo, token)`: fetches origin, adds a worktree on a throwaway branch off `origin/<base>` under `WORKTREES_DIR`, computes staleness per area file from its own `synced` commit, and when the index is missing runs `bootstrap` instead.
  It then runs `confine` and `stamp`, commits as Friday's own author with the message `Refresh the code map`, pushes `HEAD:<base>`, and removes the worktree and branch whatever happened.
  The result `{ refreshed: string[]; pushed: boolean; error: string | null; cost: number }` is written to the `code_map` row.
- `afterMerge(taskId)`: finds the repositories of the task's runs that have a PR, and for each whose `docs/map/README.md` exists on the base branch, runs `syncBase` in the background.
- `startSync(projectId, repoId?)` and `isSyncing(projectId)` mirror `repoContext/sync.ts`, with `emitState({ project_id })` after each repository.
- `status(projectId)` returns `{ running: boolean; repos: CodeMapStatus[] }`, where `CodeMapStatus` is `{ repo_id; name; present: boolean; areas: number; stale: number; synced_at: string | null; synced_sha: string | null; pushed: boolean; error: string | null; cost_usd: number }`; `stale` is computed live from `repo.path` against each file's `synced`.

### Prompt

`packages/server/src/services/runner/prompts.ts` adds `codeMapBlock(dirs, stageDef)` after the referenced documents and before the prior reports.

```
## Code map
This repository keeps a map of itself under docs/map/. Read the index below, then open only the area files that cover what this task touches instead of exploring the tree.

<index body, capped at 4000 characters>

### Area files
- docs/map/server-runner.md - Server: the runner - covers packages/server/src/services/runner/, packages/server/src/services/runner.ts
```

A repo-scope run passes its worktree; a project-scope run passes every workspace repository, each under its own `### <repo name>` heading.
A stage whose categories resolve to `null` gets no block.

### Data

One new table in `SCHEMA`, picked up on boot with no migration entry, mirrored in `rows.ts`:

```sql
CREATE TABLE IF NOT EXISTS code_map (
  repo_id INTEGER PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE,
  synced_at TEXT,
  synced_sha TEXT,
  pushed INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  error TEXT
);
```

### API

- `GET /api/projects/:id/code-map` returns `ProjectCodeMap`, project members only.
- `POST /api/projects/:id/code-map/sync` with `{ repo_id? }`, admins only, `202` with the fresh status; generates when no map exists and refreshes otherwise.

Both types are declared once in `packages/shared/src/api.ts`.

### Web

`pages/projectSettings/RepositoriesTab.tsx` gains, per repository, a map badge and a button next to the memory ones: "no code map yet" with "Generate code map"; "map current" or "N areas stale" with "Refresh code map"; "map push refused" and "map failed" in red with the error in the title.
`hooks.ts` gains `useCodeMap(projectId)` polling every three seconds while running, like `useRepoContext`.

## The steps

All on one branch, `friday/code-map`, in a worktree `C:\Users\Jwal\Desktop\Friday-code-map`.
Steps 1 and 5 touch disjoint files and run at the same time once step 0 exists.
Steps 2 and 4 run together after step 1.
Step 3 follows step 2.

| Step | What | Files | Model |
|---|---|---|---|
| 0 | This document, the shared types, the `code_map` table and `rows.ts`, the `code_map` built-in agent entry | `docs/`, `packages/shared/src/api.ts`, `db/schema.ts`, `db/rows.ts`, `services/builtinAgents.ts` | the session |
| 1 | The format and staleness modules with tests on temp git repositories | `services/codeMap/format.ts`, `stale.ts`, `*.test.ts` | sonnet |
| 2 | The agent prompts, confinement and stamping, `refreshForRun`, `syncBase`, `afterMerge`, `startSync`, `status`; tests through `mockClaude` on temp repositories with a bare remote | `services/codeMap/agent.ts`, `sync.ts`, `index.ts`, `services/codeMap.ts`, tests | opus |
| 3 | The triggers: the finalize hook, the settle hook, the two routes with zod schemas and route tests | `runner/finalize.ts`, `pr-watch.ts`, `routes/projects.ts`, tests | sonnet |
| 4 | The prompt section for repo and project scope, with prompt tests | `runner/prompts.ts`, `prompts.test.ts` | sonnet |
| 5 | The hook, the badge and button on the Repositories tab, web tests through `userEvent` | `web/src/hooks.ts`, `pages/projectSettings/RepositoriesTab.tsx`, tests | sonnet |
| 6 | Integration: the four checks, one commit per step | everything | the session |
| 7 | Friday's own map generated with the real agent; `docs/architecture.md` reduced to what is not structural; `CLAUDE.md` pointing at the index; a short `CLAUDE.md` in `packages/server`, `packages/web` and `packages/shared` | `docs/map/`, `docs/architecture.md`, `CLAUDE.md`, `packages/*/CLAUDE.md` | sonnet |
| 8 | Sandbox pass on a copy of the live database with the fake Claude: generate a map, run a Quick task that touches a covered folder, confirm the PR diff carries the refreshed area file and the stamped header, merge it by hand and watch the catch-up leave the base branch current | scratchpad | sonnet |

**Status:** steps 0 to 5 landed on friday/code-map on 2026-09-16, each reviewed.
Friday's own map was generated with the real agent the same day (12 area files, 8 minutes, about two dollars on sonnet); it exposed a header bug (the word `index` inside a covered path such as `src/index.ts` was read as the index form) and the test-file coverage rule, both fixed and tested.
Coverage of the generated map was then measured against `git ls-files`: 4 non-test source files uncovered out of 479 after the folders the bootstrap left out were added to the headers by hand.
Step 7 landed the same day: `docs/architecture.md` went from 574 to 137 lines, three invariants it alone held moved into map files, `CLAUDE.md` points at the index first, and each package has a short `CLAUDE.md`.
The refresh path was then exercised for real on this branch: the eight areas the triggers, routes, doc trim and two fixes merged from main had made stale were rewritten by the agent in 218 seconds for about one dollar, with only the lines the diff changed.
Step 8 passed on a copy of the live database on port 4622 with a fake Claude: bootstrap pushed a docs-only commit with real commit stamps, a Quick task's PR branch carried the refreshed area file stamped with the run's own HEAD, a second sync on a current map was idempotent, and a change committed straight to main was caught up by the next sync; evidence in the session scratchpad under `sandbox8/evidence.md`.
The pass showed the status lagging behind a pushed catch-up until the clone was pulled, so a successful push now also fast-forwards the clone when its base is checked out clean.
Not verified: the post-merge sweep itself, which needs the GitHub CLI and a real PR; the sandbox substituted the manual sync, which runs the same base-branch code.

**Dogfood findings for the prompts:** the bootstrap agent stopped at about 40 lines per area even when asked for 100 to 200, and its content was dense and correct, so the target became "30 to 150 lines of dense bullets"; it also listed source files one by one rather than by folder, hence the test-file rule and the prompt's preference for folder prefixes.

Agents never commit; the session gates and commits each step.

## Verification

Every step: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, all green.

Step 1 proves the header round-trips, that a folder prefix covers its descendants and a file prefix only itself, that a deleted file under a prefix makes its area stale, that an added file nobody covers makes only the index stale, and that an unknown `synced` commit reads as everything stale.

Step 2 proves, with the fake Claude, that a refresh touches only the stale files, that an edit the agent made outside `docs/map/` is reverted and an untracked file there is removed, that the stamped header carries the worktree's HEAD, that `syncBase` on a repository with a bare remote pushes exactly one docs-only commit to the base branch and removes its worktree, that a refused push records `pushed = 0` and an error without throwing, and that a repository with no index gets a bootstrap.

Step 3 proves that a run whose branch touches a covered folder reaches finalize with a refreshed file in its commit, that a run touching nothing covered starts no agent, and that a settled merge schedules a base sync for the run's repository.

Step 4 proves the block appears with the index body and one line per area, is absent when the worktree has no map, and is absent for a stage with empty categories.

Step 8 is the end-to-end proof, on a copy of the live database, that the flow works as a person would use it.

## Out of scope

- Maps for reference repositories; only repositories a run can write to get one.
- Retrying a refused push; the badge and the button are the retry.
- A per-stage switch for the map beyond the existing `memory.categories` opt-out.
- Rendering the map in the Docs tab; it is read from the repository like any file.
- Migrating the other plan documents under `docs/` into the map; they stay as the record of how the code was built.

## Round two

Decided with Jwal on 2026-09-16 after the first round merged as 197aaf1 and went live.
Same rules: one branch, `friday/code-map-2`, in `C:\Users\Jwal\Desktop\Friday-code-map-2`; agents never commit.

| Step | What | Files | Model |
|---|---|---|---|
| 0 | `uncovered` on `CodeMapStatus`; `refreshForRun` returns `{ refreshed, stale, error }`; this section | `shared/api.ts`, `codeMap/sync.ts`, `docs/` | the session |
| 1 | Status reads committed state only (`changesSince` gains a working-tree switch, off for `status`); `uncovered` counted live from `git ls-files` (source-like, non-test, outside `docs/map/`); the bootstrap prompt ends with a coverage self-check; `code_map` defaults to low effort; a refresh whose changes are all tests or docs is skipped | `codeMap/stale.ts`, `sync.ts`, `agent.ts`, `builtinAgents.ts`, tests | sonnet |
| 2 | The badge shows uncovered files in its title and as its own soft badge past a threshold | `web/src/pages/projectSettings/CodeMapStatus.tsx`, tests | sonnet |
| 3 | The PR body gets a `## Code map` section (refreshed files, or the areas still stale and why); the plan and investigate stages are asked to name the map areas they relied on and the implement stage to open those first; area lines in the prompt list at most three folder prefixes | `runner/finalize.ts`, `runner/codeMapBlock.ts`, `runner/prompts.ts`, tests | sonnet |
| 4 | Integration, the four checks, commits, merge, live restart | everything | the session |

Dropped from the list: the lead already receives every workspace repository's map (project-scope runs pass each repo's directory), so nothing to build there.
Measured before this round: the prompt block for Friday's map is about 11,900 characters, roughly 3,000 tokens, most of it the covers lists on area lines.

**Round two status:** steps 0 to 3 landed on friday/code-map-2 on 2026-09-16, each reviewed; the four checks green (1505 server tests, web suite green).

## Round three

Found on the live instance on 2026-09-16, from a real catch-up on Friday's own repository at 19f41d3: 5 of 8 stale files were rewritten and pushed fine, but the status still read 3 stale afterwards, and the clone the status reads from was not fast-forwarded because two untracked plan documents sat in it.
Three fixes, in `packages/server/src/services/codeMap/`.
`refreshForRun` and `syncBase` now restamp the union of what `confine()` reports changed and every file the agent was handed - the stale area files plus the index when it was stale too - so a file the agent correctly left untouched stops costing an agent turn on every later refresh (decision 7, revised above).
`dropTestsAndDocs()` moved from `sync.ts` to `stale.ts` and is now applied in `status.ts`'s `liveMap` as well, so a committed test-only or docs-only change no longer reads as permanently stale on the Repositories tab - it never could clear, since a refresh (which already dropped it) would never find anything to do.
`landLocally`'s dirty check now ignores untracked (`??`) lines from `git status --porcelain`, since `git merge --ff-only` already refuses on its own if an untracked file would be overwritten; only a modified or staged tracked file still blocks the fast-forward.
