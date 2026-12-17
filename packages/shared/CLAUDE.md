# @friday/shared

The wire-contract types both the server and the web app import: every API payload shape (`api.ts`) and every live-event shape (`events.ts`), declared exactly once, with no runtime code and no build step.

For structure, read the map: [`shared-types.md`](../../docs/map/shared-types.md).

## Rules specific to this package

- Declare a payload type once, here, in `api.ts` or `events.ts` - do not redeclare an API shape locally in a route file or a web component.
- No runtime code and no build step belong here; `package.json`'s `exports`/`types`/`main` point straight at `./src/index.ts`, and both `tsconfig.json`s resolve it to source.
- A new option-list constant (a set of allowed string values, like `REPO_ROLES` or `EFFORT_LEVELS`) belongs here, exported alongside the type it narrows, so a server `zod` schema and a web `<select>` are built from the same list.
- Adding a new SSE event type starts here: add the message shape to `events.ts`'s `SseMessage` union before touching `sse.ts` or `live.ts`.
- The server imports from this package with `import type` only, so compiling for the desktop bundle emits no runtime code for it - do not add anything here that needs to run.
