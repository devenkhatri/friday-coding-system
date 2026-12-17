# Friday architecture

Read [docs/map/README.md](./map/README.md) first; it is the index of the code map, kept current by every PR.
This document covers what the map does not: the boot sequence, request validation and authentication, the migration system's rules, testing conventions, and the tooling every check enforces.
Every structural area below - a package, a server service, a page folder - gets one line pointing at its map file; open that file for the files that live there, the data it owns, how it is called, and the rules specific to it.

For the ordered plan that produced most of this shape, see [`docs/code-quality-plan.md`](./code-quality-plan.md).
Not every step in that plan has landed; where this document describes something as "in progress" it means the code has not converged yet.
For the plans behind specific features referenced below, see [`docs/portability-plan.md`](./portability-plan.md) (import/export), [`docs/product-tasks-plan.md`](./product-tasks-plan.md) (repository roles, interface manifests, the lead-and-children runner model, cross-repository ordering and merging, umbrella tasks), and [`docs/task-chat-plan.md`](./task-chat-plan.md) (the per-stage chat).

## 1. Packages and scripts

Friday is an npm workspace of five packages under `packages/`; see the map's [Folders table](./map/README.md) for what each one is and [Areas table](./map/README.md) for where its area files live.

The root `package.json` runs each package's own script through npm workspaces.
`npm run typecheck` runs `tsc --noEmit` in `shared`, `server`, `web`, and `desktop`, in that order.
`npm test` runs `server`, then `web`, then `e2e` tests in sequence; `npm run test:coverage` runs server and web under `@vitest/coverage-v8` with no enforced threshold yet.
`npm run lint` runs `eslint .` at the root; `npm run format` / `npm run format:check` run Prettier.
`npm run doctor` runs the environment checker the boot banner also prints.

### No CI

There is no continuous integration workflow: the GitHub Actions minutes ran out in September 2026 and the `ci.yml` job was removed on 2026-09-07.
The four checks in `CLAUDE.md` (`npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`) run locally before every pull request instead, and Friday's own implement stage runs typecheck and the suite as its command check.
The only workflow left is `.github/workflows/release.yml`, which builds the desktop installers when a `v*` tag is pushed.
Dependabot (`.github/dependabot.yml`) opens updates monthly, grouped, with a small open pull request limit.

## 2. Boot sequence (`packages/server/src/index.ts`)

In order:

1. Register `unhandledRejection` and `uncaughtException` handlers that log and keep the process running - runs are detached child processes reattached on boot, so staying up is the right default.
2. `ensureDirs()`, seed memory tiers, `migrateLegacyState()` (one-time import from the pre-database PoC JSON store).
3. `runner.recoverActiveRuns()` - reattach any run that was mid-flight when the server last stopped.
4. Start the periodic sweeps: `reverify.listen()`, `generateEvidence.listen()`, `learning.decay()`, the computer wiring in order - `computer.ensureStopToken()` (writes the stop token the desktop hotkey presents to `POST /api/computer/stop`), the host and browser through `computer.setHost()`, `computer.setBrowser()` and `computer.registerAllTools()`, `computer.setDriver()`, `computer.recoverJobs()` - then `assistantMemory.startSweep()`, `scheduler.startSweep()`, `tunnel.bootAutostart()`, `prWatch.startSweep()`.
5. Recover orphaned chat, plan, and draft sessions.
6. Seed builtin workflows for every existing project, then `migrateBuiltinWorkflows()` to drag existing copies onto the current seeds.
7. Build the Express app: JSON body parsing (2 MB limit), cookies, `/api/health`, the auth router (unprotected), then `requireAuth` for everything else under `/api`, then the SSE endpoint and each feature router, a 404 handler, and a final error handler that maps `HttpError` to its status and everything else to 400.
8. Serve the built web app as static files if `packages/web/dist` exists, falling back to a "not built yet" message.
9. Listen, run `runDoctor()`, print the boot banner.
10. Register `SIGINT`/`SIGTERM` handlers that stop taking new connections, close every open SSE stream, stop the sweeps, and exit, with a 5-second failsafe timer.

See [`server-http.md`](./map/server-http.md) for the files behind this sequence.

## 3. Request validation

`packages/server/src/validate.ts` wraps `zod`.
A route declares a schema and parses through one of three entry points - `parseBody(schema, req.body)`, `parseParams(schema, req.params)`, `parseQuery(schema, req.query)` - each of which throws `HttpError(400, message)` on the first failing field, with a short hand-written sentence (field name, what's wrong) rather than zod's own wording.
Reusable pieces it exports: `id` (a positive integer, coerced from a path segment or JSON number), `optionalId` (null, empty string, or absent all normalize to `null`), `idList` (a deduplicated array of ids), `trimmedString(max?)` / `nonEmptyString(max?)`, `enumOf(values)`, and `optionalDate` (a `YYYY-MM-DD` string or `null`).
`z` itself is re-exported so a route can build a full `z.object({...})` schema without a separate import.
To validate a new endpoint: build a `z.object({...})` schema (inline in the route file, or a named export if other routes reuse it), call `parseBody`/`parseParams`/`parseQuery` at the top of the handler, and use the parsed, typed result for everything after.
`workflow-schema.ts`, which validates the workflow YAML/JSON shape, is built on the same `zod` import.

## 4. Auth

`packages/server/src/auth.ts`.
Sessions are a random token in an httpOnly cookie (`friday_session`), looked up against a `sessions` row joined to `users`, expiring after 30 days.
Passwords are hashed with `scrypt` (a random salt, `password:hash` stored together) and compared with `crypto.timingSafeEqual`.
Roles: `owner`, `admin`, `member` at the instance level (`UserRow.role`), plus a per-project role (`admin` or `member`) recorded in `project_members`.
`projectRole(user, projectId)` returns `'admin'` for an instance owner/admin regardless of membership, the row's role for a member, or `null` if the user cannot see the project at all.
`requireProject(user, projectId, { admin? })` throws `HttpError(404)` for no access and `HttpError(403)` for an admin-only action attempted by a plain member - a 404 rather than a 403 for "you can't see this project at all" so a project's existence is not leaked to someone outside it.
`requireAuth` is the middleware mounted on everything under `/api` except `/api/auth` and `/api/health`; it resolves the session cookie to a `User` and sets `req.user`, or responds `401`.

## 5. Database and migrations

See [`server-db.md`](./map/server-db.md) for the file layout (`db/connection.ts`, `db/schema.ts`, `db/migrations.ts`, `db/helpers.ts`, `db/rows.ts`, `db/legacy.ts`).

`CREATE TABLE IF NOT EXISTS` does not add a column to a table that already exists from an older release, so every column added after a table shipped is a migration in `db/migrations.ts`'s `MIGRATIONS` array, in the order it was introduced.
Each migration is `{ id, description, up }`; `runMigrations()` creates a `schema_migrations` table if it does not exist, then applies every migration whose `id` is not already recorded there, each inside its own transaction, and records the id after `up` returns.
To add one: append an entry to `MIGRATIONS` with a new, never-reused id.
Most entries are one call to the idempotent `addColumn(id, description, table, column, decl)` helper; also update `db/rows.ts`, and `db/schema.ts` if a fresh table should carry the column too.
Never renumber, reorder, or reword an id that has already shipped - the id is the only record a database keeps of what has been done to it.
`db/rows.test.ts` is the drift test: for every table in `TABLES` it asserts the column list matches `PRAGMA table_info(<table>)` exactly, and asserts every table SQLite actually has is listed in `TABLES`.
Add or rename a column without updating `rows.ts` and this test fails the build - that is the point.
`insert<T>(table, row)` and `update<T>(table, id, patch)` in `db/helpers.ts` build their SQL from the object's own keys; because the parameter is typed against `TableRows[T]`, a column name that does not exist on that table is a compile error, so a column name can never come from request input.
A TEXT column that holds JSON stays typed as `string` on the row interface; `parseJson<T>(value, fallback)` is the one place that parses it, returning `fallback` on a parse failure instead of throwing.

## 6. Server domains

- **Routes versus services**: read [`server-http.md`](./map/server-http.md).
- **The runner** (stages, worktrees, PRs, the Claude CLI driver): read [`server-runner.md`](./map/server-runner.md).
- **Tasks and workflows** (starting a task, the scheduler, the model ladder, merge order): read [`server-tasks-workflows.md`](./map/server-tasks-workflows.md).
- **Memory, learning, repo sync, the code map, built-in agents, chat, plan mode, the task drafter**: read [`server-ai-features.md`](./map/server-ai-features.md).
- **Operating the computer, and the assistant's own memories, goals and skills**: `services/computer/` holds the operator jobs, tool registry, risk policy and stop; read [`server-computer.md`](./map/server-computer.md) and [`server-ai-features.md`](./map/server-ai-features.md).
- **GitHub, evidence and verification, portability (import/export), project documents (Docs tab), and machine-level services**: read [`server-integrations.md`](./map/server-integrations.md).

## 7. Shared types (`@friday/shared`)

Read [`shared-types.md`](./map/shared-types.md).
The rule: a payload type is declared once, in `packages/shared/src/api.ts` or `events.ts`.
Do not redeclare a payload shape locally in a route file or a web component - import it from `@friday/shared` (or through `packages/web/src/api.ts`) instead, so a shape can only change in one place.

## 8. Web layout

- **App shell** (routing, data fetching, live events, the component kit, the voice assistant): read [`web-shell.md`](./map/web-shell.md).
- **The task page** (the task modal's tabs, thread, composer, rail): read [`web-task-page.md`](./map/web-task-page.md).
- **Board and project pages** (the board, dashboard, chat, memory, lessons): read [`web-board-tasks.md`](./map/web-board-tasks.md).
- **Settings, workflows and docs** (project settings, the workflow editor, the Docs tab, instance settings): read [`web-settings-workflows.md`](./map/web-settings-workflows.md).

Follow the pattern already used throughout: a folder with a thin re-exporting barrel at the old path, when a page file grows past a few hundred lines.

## 9. Testing

**Server tests** run against a real Express app and an in-memory SQLite database, not mocks of either.
`packages/server/src/test/setup.ts` (the vitest `setupFiles` entry) points `FRIDAY_DB_FILE` at `:memory:` and every data directory (`FRIDAY_DATA_DIR`, `FRIDAY_PROJECTS_DIR`, `FRIDAY_MEMORY_DIR`, `CLAUDE_CONFIG_DIR`) at fresh temp directories, so a test run never touches this checkout's real `data/`, `projects/`, or `memory/`.

**`test/fixtures.ts`** is the shared fixtures module every route/service test file uses instead of hand-rolling its own builders: `makeUser`/`makeOwner`, `makeProject`, `makeGithubConnection`, `makeRepo`, `makeWorkflow` (with `defaultWorkflowDef()` for the common single-stage case), `makeTask`, `makeRun`, `makeLabel`, `makeComment`, `makeQuestion`, `makePlanSession`.
Each is a thin wrapper over `insert()` that fills in the columns a row needs and returns only the fields a test typically reads, not the raw row.
It also owns the HTTP test scaffolding: `startTestApp(routers, opts?)` mounts one or more routers behind an Express app whose fake-auth middleware resolves `req.user` from a `fixture_uid` cookie (via `fetchAs(userId, path, init?)`) or a fixed default user, standing in for the real cookie-session flow so route tests exercise the handler, not login.
`withApp(userId, routers, fn)` wraps the common single-identity case: build the app, run `fn(baseUrl)`, always close.
`mockClaude()` returns the `vi.fn()` every test file assigns to a `vi.mock('../services/claude.js', ...)` mock, since the mock factory itself has to stay in each file (vitest hoists `vi.mock` above imports) but the `vi.fn()` boilerplate does not.

**Web tests** run under `jsdom` (`packages/web/vite.config.ts`'s `test.environment`) with React Testing Library.
The house rule is to **click through `userEvent`** rather than call handlers directly or fire raw DOM events, so effects and state updates flush the way they would for a real user before assertions run.

**The e2e flow helper** (`packages/e2e/src/index.mjs`) is what a verification stage in a real workflow run uses to drive a running product end to end and record what it saw: a named flow of steps run in headless Chromium via Playwright (against an Android emulator via `adb`, through `Device` in `android.mjs`, or attached to a running desktop app over its debugging port with `chromium.connectOverCDP`), producing a still after every step and a manifest naming each step with its moment in the recording.
It has its own small test suite, run as part of `npm test`'s third step, not the server/web test run.

**Coverage** is measured for server and web (`@vitest/coverage-v8`, `text-summary` + `lcov` reporters, both configs excluding `*.test.*` and `test/`) via `npm run test:coverage`.
There is no enforced coverage threshold yet.

## 10. Conventions and tooling

**TypeScript** is strict across every package (`tsconfig.base.json`), with `noUnusedLocals` on.
`@friday/shared` and `@friday/desktop` type-check with `types: []`/Node globals as appropriate; `packages/server` and `packages/web` add their own `tsconfig.json` on top.

**ESLint** (`eslint.config.js`, flat config, ESLint 9) is `typescript-eslint`'s `recommendedTypeChecked`, split per package so server/desktop get Node globals and web gets browser globals plus `eslint-plugin-react-hooks` and `eslint-plugin-react-refresh`.
A fixed set of rules is currently downgraded to `warn` rather than their recommended `error`, pending the ratchet described in the code quality plan's step 8: `no-explicit-any`, `no-unsafe-assignment`, `no-unsafe-member-access`, `no-unsafe-argument`, `no-unsafe-call`, `no-unsafe-return`, `no-floating-promises`, `no-misused-promises`, `require-await`, and `no-unused-vars` (with `argsIgnorePattern: '^_'`).
Test files (`*.test.ts(x)`, anything under `src/test/`) additionally turn the `no-unsafe-*`/`no-explicit-any` rules fully off and disable `unbound-method`, since Vitest assertions like `expect(obj.method).toHaveBeenCalledWith(...)` read a method off an object without calling it.
Do not add new `any` usage or new warnings outside test files - the plan intends to flip these to errors once the codebase is clean, and new warnings make that harder.

**Prettier** (`.prettierrc.json`): 120-character print width, single quotes, trailing commas everywhere, `arrowParens: avoid`, semicolons on, 2-space indent, LF line endings.
`eslint-config-prettier` is the last entry in the ESLint config so no stylistic rule fights Prettier.
Markdown is excluded from Prettier's formatting.

**House rules for Markdown** (this repository's own convention, not Prettier's): no em dashes anywhere - use a plain dash; put each full sentence on its own line.

**Commit and PR habits** visible in the log: one pull request per task branch, named `friday/<NN>-<slug>` (matching a task's number and a slugified title); merge `main` into the task branch and resolve conflicts before opening the PR; commit messages are one or two sentences describing why, not a changelog of what changed line by line.
