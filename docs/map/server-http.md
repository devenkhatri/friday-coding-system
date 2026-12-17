<!-- friday-map covers=packages/server/src/index.ts,packages/server/src/auth.ts,packages/server/src/sse.ts,packages/server/src/validate.ts,packages/server/src/env.ts,packages/server/src/log.ts,packages/server/src/util.ts,packages/server/src/routes/,packages/server/src/test/,packages/server/src/seed-workflows.test.ts synced=2c211571088d16c1ce05eaf57ab1966a61194ac9 -->
# Server: boot, routes and validation

This is how a browser request becomes a typed, authenticated call into a service and a typed response, and how the server starts up and shuts down.
Its lifecycle: `index.ts` runs once at process start, builds the Express app and every router, listens, and registers the shutdown handlers that run once at process end; everything else here is called per request.

## Files

- `index.ts` - the boot sequence: exception handlers, `ensureDirs`/legacy migration, `runner.recoverActiveRuns()`, the periodic sweeps (`reverify`, `generateEvidence`, `learning.decay`, `scheduler`, `tunnel`, `pr-watch`), orphaned session recovery, builtin workflow seeding, the Express app (body parsing, cookies, `/api/health`, the auth router, `requireAuth`, SSE, every feature router, 404 and error handlers), serving the built web app, `runDoctor()`, and the `SIGINT`/`SIGTERM` shutdown sequence. The one place every route's `Router` is mounted, with an inline `eslint-disable` for that import.
- `auth.ts` - sessions (`friday_session` httpOnly cookie, 30-day expiry), `scrypt` password hashing, `requireAuth` middleware, roles (`owner`/`admin`/`member` plus a per-project role), `projectRole()` and `requireProject()`.
- `sse.ts` - the single `EventEmitter` (`bus`) every part of the server emits onto, and the `/api/events` handler that turns bus events into a per-connection SSE stream. `emitState(scope?)`, `taskScope()`, `runScope()`, membership-scoped delivery (`canSee`), and the 150ms coalescing window for `state` events.
- `validate.ts` - `parseBody`/`parseParams`/`parseQuery` over `zod`, throwing `HttpError(400, ...)`; reusable pieces `id`, `optionalId`, `idList`, `trimmedString`, `nonEmptyString`, `enumOf`, `optionalDate`; re-exports `z`.
- `env.ts` - every path and directory constant (`DATA_DIR`, `PROJECTS_DIR`, `RUNS_DIR`, `WORKTREES_DIR`, `ROOT`, `PORT`, and more) and `ensureDirs()`.
- `log.ts` - the structured logger (`debug`/`info`/`warn`/`error`), level read once from `FRIDAY_LOG_LEVEL`.
- `util.ts` - `HttpError`, `nowIso`, `truncate`, `errorMessage`, `asRecord`, `str`, `slug`, `parseMarker`, `redactSecrets`, and other small cross-cutting helpers every service imports.
- `routes/` - one file per resource (`tasks.ts`, `projects.ts`, `workflows.ts`, `runs.ts`, `docs.ts`, `chat.ts`, `planMode.ts`, `github.ts`, `repos.ts`, `attachments.ts`, `portability.ts`, `assistant.ts`, `fs.ts`, `setup.ts`, `system.ts`, `auth.ts`), each exporting only a `Router`. A route parses the request, calls `requireProject`/`projectRole`, calls a service, and responds with a typed shape from `@friday/shared` - nothing else. `projects.ts` is the largest: project/repo/member/label CRUD, MCP settings, repo-context sync, and the code map's `GET`/`POST .../code-map(/sync)` pair (`server-ai-features.md`'s `codeMap.ts`). `repos.ts` is the sidebar's status row and Settings > Repositories' shared surface: `GET .../repo-heads` (each repo's checked-out branch, live from git), `POST .../repos/:repoId/checkout` (admin-only), `POST .../repos/:repoId/sync` (any member, pulls with their own credentials); registering/unregistering a repo and the base branch it starts new tasks from stay in `projects.ts`, and what a GitHub account can reach stays in `github.ts`.

## How it fits

`index.ts` is the composition root: it is the only file that imports every route module and every top-level service to wire the boot sequence.
Every route handler imports services (never the other way around) and validation schemas; `routes/tasks.ts` is the reference shape to copy for a new endpoint.
`sse.ts` is read by `packages/web/src/live.ts` on the client side, and written to by `emitState`/`bus.emit` calls scattered through nearly every service.
`auth.ts` is imported by every route and by `sse.ts` to resolve `req.user` and connection membership.

## Rules

- A route never holds domain logic and a service never imports from `routes/` - enforced by a `no-restricted-imports` ESLint rule on `services/**`, `index.ts`, `db/**`, `auth.ts`, and `sse.ts` (`eslint.config.js`).
- Every request is validated through `validate.ts`'s `parseBody`/`parseParams`/`parseQuery`; never hand-coerce `req.body`/`req.params`/`req.query`.
- `emitState` calls must carry `{ project_id }` (and `{ task_id }` when relevant) so an event reaches only the right connections and the right query keys refetch; omit the scope only when the change genuinely cannot be attributed to one project.
- `requireProject` throws `404` for "cannot see this project at all" and `403` for "can see it but this action is admin-only" - a project's existence is never leaked to someone outside it.
