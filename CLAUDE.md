# Friday

This file is for the agents that build Friday - Friday's own workflows run Claude Code against this repository.

Read [`docs/map/README.md`](./docs/map/README.md) first and open only the area files the task touches; it is the code map, kept current by every PR.
Then read [`docs/architecture.md`](./docs/architecture.md) for what the map does not cover: the boot sequence, request validation and auth, the migration system, and testing conventions.
Read [`docs/code-quality-plan.md`](./docs/code-quality-plan.md) for the ordered improvement plan this codebase is partway through; it explains why some rules below are phrased as "converging on" rather than "true everywhere yet".

## Before finishing any task

Run all four, and fix what they find:

```
npm run typecheck
npm run lint
npm run format:check
npm test
```

## Rules that are easy to violate

- **Routes never hold domain logic; services never import from routes.** A route parses the request, validates it, calls a service, and responds. `eslint.config.js` enforces this with a `no-restricted-imports` rule on `services/**`, `index.ts`, `db/**`, `auth.ts`, and `sse.ts` - do not add a new route-held helper that a service imports.
- **Add a migration entry rather than editing `SCHEMA` for an existing table.** Append a new, never-reused id to `MIGRATIONS` in `packages/server/src/db/migrations.ts`. Never renumber, reorder, or reword an id that has already shipped.
- **Update `packages/server/src/db/rows.ts` whenever a column changes.** The drift test (`db/rows.test.ts`) fails the build otherwise.
- **Declare a payload type once, in `packages/shared/src/api.ts` or `events.ts`.** Do not redeclare an API shape locally in a route file or a web component.
- **Validate every request through `validate.ts`.** Use `parseBody`/`parseParams`/`parseQuery` with a zod schema; do not hand-coerce `req.body`/`req.params`/`req.query`.
- **Scope `emitState`.** Pass `{ project_id }` (and `{ task_id }` when relevant) so the event reaches only project members and clients refetch only what changed. Omit the scope only when the change genuinely cannot be attributed to one project.
- **No `any` in new code, and no new lint warnings.** `no-explicit-any` and the `no-unsafe-*` rules are currently warnings pending a ratchet to errors; adding more makes that harder. Test files are exempt from this.
- **Use the shared test fixtures.** Reach for `packages/server/src/test/fixtures.ts` (`makeUser`, `makeProject`, `makeRepo`, `makeWorkflow`, `makeTask`, `makeRun`, `startTestApp`/`withApp`, `mockClaude`, ...) instead of writing new builders.
- **Use `toastError` in the web.** A failed request's `catch` block should call `toastError(err)` from `ui.tsx`, not repeat `catch (err: any) { toast(err.message, 'error'); }`.
- **Click through `userEvent` in web tests**, not raw DOM events or direct handler calls, so effects flush before assertions.
- **Keep files under about 400 lines; split with a barrel when one grows past that.** See `pages/task/` and `pages/board/` (and `services/runner/`) for the pattern: real implementation in the folder, a thin re-exporting file at the old path so existing imports keep working.
- **Markdown: one full sentence per line, and no em dashes** - use a plain dash instead.
- **The code map under `docs/map/` is refreshed by the run itself before the PR; do not edit its header comments by hand**, and add a covers prefix when you create a new top-level folder.
- **Never commit `data/`, `projects/`, `memory/`, or build output** (`dist/`, `packages/desktop/release`, `packages/desktop/server`, `packages/desktop/build`, `coverage/`).

## The live instance

Friday may already be running from this checkout on port 4520 (a real, human-facing instance, not a fixture).
Never restart it and never rebuild the web bundle (`npm run build`) without being asked - both would interrupt whoever is using it.
