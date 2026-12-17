# Friday code quality plan

An assessment of the codebase as of 2026-09-05, and an ordered plan to raise its quality.
The plan is written so each step is one pull request that lands green on its own.

## Where the code stands

The numbers below come from the working tree at commit 612842c.

| Measure | Server | Web | Desktop | E2E helper |
|---|---|---|---|---|
| Source lines (non-test) | ~17,000 | ~14,300 | ~450 | ~520 |
| Test lines | ~13,500 | ~8,400 | 0 | ~315 |
| Test files / tests | 63 / 584 | 40 / 376 | none | 2 |
| Test run time | 24s | 40s | n/a | n/a |
| `any` in production code | 216 | 150 | 10 | n/a (JS) |
| Files over 1,000 lines | 3 | 2 | 0 | 0 |

Typecheck passes and every test passes.
Lint and format configuration: none.

### What is genuinely good

- Strict TypeScript everywhere, with `noUnusedLocals` on, and zero `@ts-ignore` or TODO markers.
- The test suite is large, fast, and realistic: route tests run a real Express server over an in-memory SQLite database and mock only the Claude CLI.
- CI typechecks, builds, and runs each package's tests in a matrix so a red run names the package.
- Modules carry unusually good "why" comments that explain design intent, not just mechanics.
- Security fundamentals are sound: scrypt password hashing, timing-safe comparison, httpOnly cookies, secret redaction on transcripts, admin-only filesystem browsing, and per-user GitHub tokens passed as per-command headers.
- The detached-agent design, where runs survive server restarts and reattach on boot, is robust and well isolated in `services/claude.ts`.
- Dependencies are lean and every listed package is used.

### The problems, ranked by how much they cost over time

**1. No enforcement layer.**
There is no ESLint, Prettier, editorconfig, git hook, or coverage report.
The compiler's unused-locals check is the only automated style guard.
Nothing catches floating promises, missing effect dependencies, unsafe `any` flows, or unused imports in JSX.
Every other item in this list is harder to fix and easier to regress without this one.

**2. Type safety is eroding at the database boundary.**
299 database calls are written as `many<any>` or `one<any>`, and the default row type is `Record<string, any>`.
Row interfaces are scattered across services: fourteen `*Row` interfaces, three of them named `SessionRow` in different files, two named `DraftRow`.
The result is that a column rename breaks nothing at compile time.

**3. API types are duplicated by hand between server and web.**
`packages/web/src/api.ts` is 723 lines whose header says the types "mirror the server's route payloads".
There is no shared package, so every route change is a chance for the two to drift silently.

**4. Four god modules carry most of the domain.**
`services/runner.ts` is 2,184 lines mixing prompt building, run lifecycle, evidence collection, check and judge rounds, mid-run messaging, follow-ups, and crash recovery.
Its `runStage` function alone is about 330 lines.
`pages/TaskModal.tsx` is 2,114 lines holding roughly 40 components and 29 pieces of state.
`pages/Board.tsx` is 1,381 lines and `services/assistant.ts` is 1,261.
`db.ts` at 836 lines holds the schema, two separate migration mechanisms, query helpers, and a one-time legacy import.

**5. The dependency direction between routes and services is inverted in places.**
`services/runner.ts`, `services/assistant.ts`, and `services/demo.ts` import domain helpers from route files.
`index.ts` imports seeding and migration functions from `routes/workflows.ts`.
Route files also hold raw SQL: 62 calls in `routes/tasks.ts`, 36 in `routes/projects.ts`, 23 in `routes/github.ts`.
Domain logic that lives in a route file cannot be reused or tested without an HTTP layer around it.

**6. Request bodies are validated ad hoc.**
`req.body` is read 145 times across route files, each site coercing with `String(x ?? '')` or `Number(x)` and checking by hand.
There is no schema validation library and no single place that says what a request looks like.

**7. Live events are broadcast to everyone and refetch everything.**
`sse.ts` sends every run, chat, plan, and draft event to every connected session regardless of project membership.
On a LAN instance with project roles, that leaks activity across projects.
On the client, every `state` event calls `invalidateQueries()` with no key, so every write on the server refetches every query on every open tab.
The web app then relays events through untyped `window.dispatchEvent` custom events consumed in six places.

**8. Schema migrations are two mechanisms with no version record.**
`migrateSchema()` at `db.ts:555` and the module-level `ensureColumn()` calls at `db.ts:737` both add columns on boot, in different styles.
There is no `schema_migrations` table, so there is no way to know which migrations a given database has received.

**9. Repetition that a helper would remove.**
The web app contains the exact line `catch (err: any) { toast(err.message, 'error'); }` 91 times.
Test fixture builders are copied across files: `makeProject` is defined 20 times, `makeOwner` and `makeRepo` 10 times each, in 26 test files.
Two functions exist in production only for tests (`contextBlocksForTest`, `collectEvidenceForTest`).

**10. Process and repository hygiene gaps.**
The server has no `unhandledRejection` handler and no graceful shutdown on SIGTERM, while the desktop main process has both.
Logging is 44 ad hoc `console.*` calls with no levels.
The desktop package is excluded from the root `typecheck` script, so CI only typechecks it on a release tag.
Four one-off `scripts/repro-*.mjs` files are committed at the repo root.
The `/api/health` version string is hardcoded rather than read from `package.json`.
There is no `.nvmrc`, no Dependabot, and no coverage measurement.

**11. Conventions are unwritten.**
The README architecture section is good, but nothing records where a row type goes, how to add a migration, how to add an SSE event, or that services must not import from routes.
Given that most of this code is written by agents running Friday's own workflows, unwritten conventions get violated quickly.

## The plan

Steps are grouped into four phases.
Guardrails come first so the refactors that follow are safe.
Types come before structural splits so the split modules get correct signatures on day one.
Each step is sized for one pull request.
Steps marked mechanical suit a Sonnet or Haiku agent; the rest want the session model.

### Phase 0: guardrails

1. **Add ESLint and Prettier.** Flat config at the root using `typescript-eslint` recommended-type-checked, `eslint-plugin-react-hooks`, and `eslint-plugin-react-refresh` for web. Add `lint` and `format:check` scripts to the root and a `lint` job to CI. Land it with `no-explicit-any` and `no-unsafe-*` set to warn so the first PR is green, then ratchet in step 8. Add `.editorconfig` and `.nvmrc` (22) in the same PR. Mechanical.
2. **Typecheck the desktop package in CI.** Add `-w @friday/desktop` to the root `typecheck` script. Mechanical.
3. **Measure coverage.** Add `@vitest/coverage-v8` to server and web, emit a summary in CI, no threshold yet. Mechanical.
4. **Server process hardening.** Add `unhandledRejection` and `uncaughtException` handlers that log and keep running, and a SIGTERM/SIGINT handler that closes the HTTP server and SSE connections before exit. Replace `console.*` with a small `log.ts` module offering `debug`, `info`, `warn`, `error` and a `FRIDAY_LOG_LEVEL` switch.
5. **Repository hygiene.** Move `scripts/repro-*.mjs` into the flows under `e2e/friday/` where they still add value and delete the rest. Read the health endpoint's version from `package.json`. Add a Dependabot config for npm and GitHub Actions. Mechanical.

### Phase 1: type safety

6. **One row type per table.** Create `packages/server/src/db/rows.ts` with an interface per table, derived from the `SCHEMA` string. Change the default `Row` type to `Record<string, unknown>`. Replace the 299 `many<any>` and `one<any>` calls file by file, starting with `db.ts`, `auth.ts`, then routes, then services. Delete the scattered per-service `*Row` interfaces as each one becomes redundant. Mechanical per file once `rows.ts` exists.
7. **A shared types package.** Add `packages/shared` to the workspaces holding the API payload interfaces now in `web/src/api.ts` plus the `ClaudeEvent` and SSE event unions. Have each route type its response with them, and have the web client import them. Delete the hand-mirrored copies.
8. **Ratchet the lint rules.** Once steps 6 and 7 land, flip `no-explicit-any` and the `no-unsafe-*` rules to error. Fix the remaining sites, which will mostly be `catch (err: any)`.
9. **Web error and event helpers.** Add `toastError(err: unknown)` and replace the 91 identical catch blocks. Type `useRunEvents` and its siblings with the shared event union. Mechanical.
10. **Request validation.** Adopt `zod` with a `validate(schema)` middleware helper that throws `HttpError(400)` with the field path in the message. Migrate `routes/tasks.ts` and `routes/projects.ts` first, since they hold 78 of the 145 body reads, then the remaining route files one PR each. Move the hand-rolled checks in `workflow-schema.ts` onto the same library so the marketplace YAML and the API share one definition.

### Phase 2: structure

11. **Split the runner.** Turn `services/runner.ts` into a `services/runner/` folder: `prompts.ts`, `lifecycle.ts`, `evidence.ts`, `checks.ts` (command and judge rounds), `messages.ts` (interventions and steering), `followups.ts`, `recovery.ts`, and an `index.ts` that re-exports today's public surface so no caller changes. Break `runStage` into named steps along the way. Move the two `*ForTest` exports into a test helper that imports the internal modules directly.
12. **Split the task modal and the board.** Turn `pages/TaskModal.tsx` into `pages/task/` with one file per tab, one per composer, and a `hooks.ts`. Turn `pages/Board.tsx` into `pages/board/` the same way; `RunStrip`, `DoneDialog`, and `NewTaskModal` are already separable. Existing tests keep passing because they import by name.
13. **Move domain logic out of routes.** Relocate `taskNumberMap`, `taskNumber`, `taskIdByNumber`, `displayId`, `setTaskRepos`, `createTask`, `seedBuiltinWorkflows`, and `migrateBuiltinWorkflows` into services. Then add an ESLint `no-restricted-imports` rule so nothing under `services/` or `index.ts` may import from `routes/`. Routes become parse, validate, call a service, respond.
14. **Versioned migrations.** Add a `schema_migrations` table and a single ordered list of `{ id, up }` entries. Fold both `migrateSchema()` and the `ensureColumn()` calls into that list. Split `db.ts` into `db/connection.ts`, `db/schema.ts`, `db/migrations.ts`, `db/helpers.ts`, and `db/legacy.ts`. Keep `insert()` and `update()` but have them accept only keys from the row types, so column names can never come from request input.
15. **Scoped, typed live events.** On the server, register each SSE connection with the projects its user can see and deliver run, chat, plan, and draft events only to members. Send `state` events with a scope (`{ project_id }`, `{ task_id }`) and have the client invalidate matching query keys instead of everything. On the client, replace the `window.dispatchEvent` relay with a typed emitter and a `useLiveEvent(type, filter, handler)` hook.

### Phase 3: tests, operations, and conventions

16. **Shared test fixtures.** Add `src/test/fixtures.ts` with `makeOwner`, `makeProject`, `makeRepo`, `makeWorkflow`, `makeTask`, `makeRun`, and a `startTestApp(router)` helper. Replace the copies in the 26 test files. Mechanical.
17. **Coverage floors.** Set per-package thresholds at the measured value from step 3 and raise them by a few points with each phase. Fail CI on a drop.
18. **Write the conventions down.** Add `docs/architecture.md` covering the module layout, the routes-versus-services rule, where row and API types live, how to add a migration, and how to add an SSE event. Add a project-level `CLAUDE.md` that points agents at it, since Friday's own agents write most of this code.

## Order and sizing

| Phase | Steps | PRs | Depends on |
|---|---|---|---|
| 0 Guardrails | 1 to 5 | 5 | nothing |
| 1 Type safety | 6 to 10 | about 12 (step 6 and 10 are several PRs each) | phase 0 |
| 2 Structure | 11 to 15 | 5 | steps 6, 7 |
| 3 Tests and conventions | 16 to 18 | 3 | phase 2 |

Steps 1, 2, 3, 5, 9, and 16 are pure mechanical work and are good candidates for Friday's own Quick fix or Refactor workflows on a Sonnet worker with a judge check.
Steps 6 and 10 are mechanical per file but need one careful first PR to set the pattern.
Steps 11, 14, and 15 change behaviour boundaries and deserve the strongest model and a human review of the diff.

## What this plan does not do

It does not rewrite the runner's control flow, replace SQLite, or change the workflow format.
It does not add a UI component library beyond the shadcn primitives already in place.
It does not touch the e2e helper, which is small, plain JavaScript, and has its own tests.
