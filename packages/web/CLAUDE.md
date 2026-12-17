# @friday/web

A React + Vite + TypeScript single-page app: routing with `react-router-dom`, data fetching with TanStack Query, styling with Tailwind v4 and `shadcn/ui` primitives.

For structure, read the map: [`web-shell.md`](../../docs/map/web-shell.md), [`web-task-page.md`](../../docs/map/web-task-page.md), [`web-board-tasks.md`](../../docs/map/web-board-tasks.md), [`web-settings-workflows.md`](../../docs/map/web-settings-workflows.md).

## Rules specific to this package

- Import a payload type from `@friday/shared` through `./api`; never redeclare an API shape locally in a component.
- Use `toastError(err)` from `ui.tsx` in a failed request's `catch` block, not a hand-written `catch (err: any) { toast(err.message, 'error'); }`.
- Click through `userEvent` in tests, not raw DOM events or direct handler calls, so effects flush before assertions.
- Keep files under about 400 lines; split with a barrel when one grows past that (see `pages/task/`, `pages/board/` for the pattern).
- A new query key's first segment goes in `PROJECT_KEYED` (`live.ts`) only if its second segment is really a project id, or a scoped `state` event will fail to invalidate it.
- Subscribe to live events only through `live.ts`'s `useLiveEvent`/`onLive`; do not read handler/filter through `useCallback` expecting to control resubscription.
- Fetch through `api.ts`'s typed client; nothing else should call `fetch` directly against `/api`.
