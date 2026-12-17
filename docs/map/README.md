<!-- friday-map index synced=b52724aa2f6283ee58a6c45973fbcdc0d779ae8f -->
# Friday

Friday is a task board whose tickets are executed by AI agents (headless Claude Code sessions) on the user's own machines, from spec through a pull request.
It runs as an npm workspace: an Express/SQLite server, a React single-page app, a small shared-types package, an Electron desktop shell, and a Playwright-based flow runner.

## Folders

- `packages/server/` - Express 5 on Node, SQLite via `node:sqlite`, every domain service (the runner, chat, memory, GitHub, evidence, and more)
- `packages/web/` - the React + Vite + TypeScript single-page app (TanStack Query, Tailwind v4, `shadcn/ui`)
- `packages/shared/` - the API and event payload types both sides import; no runtime code
- `packages/computer/` - the host processes that operate this machine: the JSON-lines protocol and the Windows host
- `packages/desktop/` - the Electron shell around the same web UI, with the server bundled into one file
- `packages/e2e/` - the flow-recording helper a verification stage uses to drive a running product with Playwright
- `e2e/friday/` - Friday's own recorded product flows, read by its own verification stages
- `marketplace-registry/` - the community workflow registry this repository also publishes to
- `docs/` - the plans this codebase was built from, `architecture.md`, and this map

## Areas

| Area | File | What it covers |
|---|---|---|
| Server: boot, routes and validation | `server-http.md` | how a request enters, is authenticated, validated, and answered |
| Server: database and migrations | `server-db.md` | schema, migrations, row types, the drift test |
| Server: the runner | `server-runner.md` | how a task becomes stages, worktrees, and PRs; the Claude CLI driver |
| Server: tasks and workflows | `server-tasks-workflows.md` | task/workflow domain logic, starting a task, the scheduler, the model ladder |
| Server: memory, learning and agent context | `server-ai-features.md` | memory tiers, lessons, repo sync, the code map, chat, plan mode, the drafter |
| Server: integrations and platform services | `server-integrations.md` | GitHub, evidence and verification, portability, docs, and machine-level services |
| Server: computer control | `server-computer.md` | the host processes, the tool registry, risk policy, audit log, the stop, and operator jobs |
| Server: autopilot, features and media | `server-autopilot-media.md` | hands-off task driving, auto-merge, the feature page, and the media seam a Video run generates through |
| Shared types | `shared-types.md` | the API and event payload contracts both halves import |
| Web: app shell | `web-shell.md` | routing, data fetching, live events, the component kit, the voice assistant and its full-screen page |
| Web: the task page | `web-task-page.md` | the task modal's tabs, thread, composer and rail |
| Web: board and project pages | `web-board-tasks.md` | the board, dashboard, chat, memory and lessons pages |
| Web: settings, workflows and docs | `web-settings-workflows.md` | project settings, the workflow editor, the Docs tab, instance settings |
| Clients and tooling | `clients-tooling.md` | the Electron desktop shell and the Playwright flow runner |
