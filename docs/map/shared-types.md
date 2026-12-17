<!-- friday-map covers=packages/shared/src/ synced=2c211571088d16c1ce05eaf57ab1966a61194ac9 -->
# Shared types

`@friday/shared` is the wire-contract types both the server and the web app import: every API payload shape and every live-event shape, declared exactly once. It has no runtime code and no build step, so its lifecycle is just "edited, then both consumers pick up the change immediately" - the server via `import type`, the web app via Vite resolving the workspace alias straight to source.

## Files

- `api.ts` - every API payload interface: `User`, `Project`, `Repo`, `TaskDetail`, `BoardData`, `WorkflowDef`/`StageDef`, `Gate`, `RunRow`-facing payloads, `Decision`, `DashboardPayload`, `RepoHead`/`ProjectRepoHeads` (the sidebar status row's per-repository branch/dirty state), `TaskImportPreview`/`ProjectImportResult` and the rest of the portability shapes, `MarketplaceEntry`, `SetupStepId`/`SetupJobStatus`, `ModelLadder`/`Rung`/`RungName`, `EffortLevel`, `ModelEntry`, `ClaudeUsage`/`ProjectUsage`, `GitIdentity`, `DoctorReport`/`Check`, `ProposedFollowUp` (task #140: the `{title, description}` follow-up ticket a finished stage's result recommended, on `StageState.proposed_task`), `StageSayRequest`/`StageSayResult`/`STAGE_SAY_DELIVERIES` (a stage box's `POST .../say`, including the `attachment_ids` it sends with the words), `Attachment` (a task/evidence/whiteboard file, content-addressed, `input`/`evidence` kind), and the option-list constants (`REPO_ROLES`, `RUNGS`, `EFFORT_LEVELS`, and more) derived types are built from.
- `events.ts` - `RunEvent` and the `SseMessage` union: `state` (with optional `{ project_id?, task_id? }` scope) and the `run_event`/`chat_event`/`plan_event`/`draft_event` envelopes, each carrying the ids identifying which run/session/draft it belongs to plus a `project_id`; `SaidAttachment` (id/filename/media_type) is the shape `RunEvent.attachments` carries on a `human`/`stage_held`/`stage_revised` event, so a stage's chat can show the files a message went out with.
- `index.ts` - re-exports both files; this is the only import path either consumer should use.

## How it fits

The server imports from it with `import type` only, so compiling for the desktop bundle emits no runtime code for this package.
`packages/web/src/api.ts` re-exports the whole package (`export type * from '@friday/shared'`), so the rest of the web app imports payload types through `./api`.
Every route in `packages/server/src/routes/` builds its response against one of these types; every SSE emission in `packages/server/src/sse.ts` and every service that calls `emitState`/`bus.emit` uses `events.ts`'s shapes.
Owns no data itself - it is pure type declarations, consumed by both other packages, never a runtime dependency of anything.

## Rules

- A payload type is declared once, here - never redeclare an API shape locally in a route file or a web component; import it from `@friday/shared` (or through `web/src/api.ts`).
- Adding a new SSE event type starts here: add the message shape to `events.ts`'s `SseMessage` union before touching `sse.ts` or `live.ts`.
- No runtime code and no build step belong in this package; `package.json`'s `exports`/`types`/`main` point straight at `./src/index.ts` and both `tsconfig.json`s resolve it to source, so a compiled artifact here would go unused by both consumers.
- A new option-list constant (a set of allowed string values) belongs here, exported alongside the type it narrows, so the server's `zod` schema and the web's `<select>` options are built from the same list rather than two hand-typed copies.
