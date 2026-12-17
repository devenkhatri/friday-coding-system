# @friday/server

Express 5 on Node, run with `tsx`; SQLite via `node:sqlite`; every domain service (the runner, chat, memory, GitHub, evidence, and more).

For structure, read the map: [`server-http.md`](../../docs/map/server-http.md), [`server-db.md`](../../docs/map/server-db.md), [`server-runner.md`](../../docs/map/server-runner.md), [`server-tasks-workflows.md`](../../docs/map/server-tasks-workflows.md), [`server-ai-features.md`](../../docs/map/server-ai-features.md), [`server-integrations.md`](../../docs/map/server-integrations.md).
For the boot sequence, request validation, auth, and the migration system, read [`docs/architecture.md`](../../docs/architecture.md).

## Rules specific to this package

- A route parses the request, validates it, calls a service, and responds - it never holds domain logic, and a service never imports from `routes/` (enforced by `eslint.config.js`'s `no-restricted-imports` rule).
- Validate every request through `validate.ts`'s `parseBody`/`parseParams`/`parseQuery`; never hand-coerce `req.body`/`req.params`/`req.query`.
- Add a migration entry rather than editing `SCHEMA` for an existing table: append a new, never-reused id to `MIGRATIONS` in `db/migrations.ts`.
- Update `db/rows.ts` whenever a column changes - `db/rows.test.ts` fails the build otherwise.
- Scope `emitState`: pass `{ project_id }` (and `{ task_id }` when relevant) so an event reaches only the right connections and clients refetch only what changed.
- Use `runAs(key)` (`services/builtinAgents.ts`) for any new non-workflow AI call instead of hardcoding a model id.
- Use the shared test fixtures (`test/fixtures.ts`: `makeUser`, `makeProject`, `makeRepo`, `makeWorkflow`, `makeTask`, `makeRun`, `startTestApp`/`withApp`, `mockClaude`) instead of writing new builders.
- No `any` in new code outside test files, and no new lint warnings (`no-explicit-any`/`no-unsafe-*` are warnings pending a ratchet to errors).
