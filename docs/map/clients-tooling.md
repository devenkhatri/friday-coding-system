<!-- friday-map covers=README.md,packages/desktop/,packages/e2e/,marketplace-registry/,e2e/,package.json,package-lock.json,tsconfig.base.json,eslint.config.js,.prettierrc.json,.github/,packages/server/package.json,packages/server/tsconfig.json,packages/server/tsconfig.build.json,packages/server/vitest.config.ts,packages/server/seed-data/,packages/shared/package.json,packages/shared/tsconfig.json,packages/web/package.json,packages/web/tsconfig.json,packages/web/vite.config.ts,packages/web/components.json,CLAUDE.md,docs/architecture.md,docs/code-map-plan.md,packages/server/CLAUDE.md,packages/web/CLAUDE.md,packages/shared/CLAUDE.md synced=af8aa1119cb1800103a748d0ce9e88e3dda78a00 -->
# Clients and tooling

Two ways Friday's own output is consumed outside the server/web pair - a desktop shell and a flow-recording test runner - plus the community workflow registry and Friday's own recorded product flows. Each has its own lifecycle: the desktop app is built and installed once per release; the e2e package runs inside a verification stage every time one drives the product; the registry and the flow files are read, not executed by Friday's own process.

## Files

**`packages/desktop/`**
- `src/main.ts` - the Electron main process: tray icon, the customisable talk shortcut, always-on microphone for the wake word, launch at login, self-update; spawns the bundled server as a child `utilityProcess` so the user installs nothing else, with data in the OS user-data folder rather than the install directory. It runs two windows: the main one (whose `backgroundThrottling` is off, because it keeps the microphone and the conversation's timers even while hidden) and the assistant overlay - transparent, frameless, always on top, mouse-ignoring, shown with `showInactive()` and given focus only when the renderer asks for it to be typed into, pinned to the bottom right of the primary display's work area, loading the same bundle at `/overlay`. Snapshots and commands are relayed one hop through here because the two windows cannot talk to each other; a send that the assistant cannot afford to lose goes through `sendToAssistant`, which rebuilds the main window hidden if it was closed for real and queues the message until the page reports `friday:ready` (the preload registers a channel only when the web app subscribes to it, so "loaded" is not enough), while `sendToPage` simply drops what a fresh page reads for itself. With the overlay on, closing the workspace only hides it whatever `closeToTray` says, since a destroyed window behind a live widget is an ornament. `desktop-prefs.json` holds `hotkey`, `pushToTalk`, `wakeWord`, `wakeWordPhrase`, `overlay`, `openAtLogin`, `closeToTray` and the update token. Push to talk reads a release off the OS's own key repeat, since `globalShortcut` has no key-up event; `HOLD_SUPPORTED` turns that off on macOS, where a hot key fires once per press and never repeats, so there the shortcut sends `toggle` instead (and `pushToTalk` defaults off, and the tray drops the switch). A `toggle` is resolved by the window, the only side that knows whether the microphone is live.
- `src/preload.ts` - `contextBridge.exposeInMainWorld('friday', ...)`: what the web app can see of the shell (`desktop: true`, platform, version, prefs, update controls, `captureScreen` for the assistant's "look" action, `hotkeyAvailable`, and the overlay relay - `publishOverlayState`/`onOverlayState`, `sendOverlayCommand`/`onOverlayCommand`, `setOverlayInteractive`, `setOverlayFocused`). One preload serves both windows, so `overlay: true` (set from an `additionalArguments` flag, not the URL) is how the page knows which one it is in. The web code checks `window.friday` to know it is running on the desktop.
- `scripts/bundle-server.mjs` - bundles the compiled server (`packages/server/dist`) into one file via `esbuild`, inlining every non-builtin dependency so the desktop app ships with no `node_modules` and no `tsx` at runtime; also copies the MCP shim (`packages/server/bin/friday-computer-mcp.mjs`) to the bundle so the operator's Claude Code process can spawn the computer-control MCP bridge and post tool calls back to the server.
- `electron-builder.yml` - the installer/packaging config; `build/` holds the tray and app icons it references.

**`packages/e2e/`**
- `src/index.mjs` - the flow helper itself: `flow()`/`step()` run a named sequence of steps in headless Chromium via Playwright, recording video and a still after every step, and write the manifest `services/evidence.ts` reads.
- `src/android.mjs` - `Device`, driving an Android emulator through `adb` for a mobile flow.
- `src/changed.mjs` - `findSpecs`/`selectSpecs`/`resolveBaseRef`/`changedSpecs`: which spec files under `e2e/friday/` to run, and (`--changed`) which ones the current branch actually touched relative to the base branch; published as `@friday/e2e/changed` (`changed.d.mts` its types) so `services/reverify.ts` asks the same question through the same implementation rather than keeping a second copy.
- `src/fsx.mjs` - small filesystem helpers (`removeDirWithRetry` and the like) shared by the runner and its tests.
- `src/voice.mjs` - the voice harness: plays a WAV file into Chromium as the microphone so the real on-device detector/transcriber are under test; only the brain (`/api/assistant/say`) is stubbed.
- `src/browser-host.mjs` - the browser as a host on the computer host protocol (JSON lines on stdin/stdout): one persistent Friday-owned profile driven by Playwright roles and names, with an accessibility snapshot for reading; the server starts it lazily through `spawnBrowserHost()` and its tests are in `test/browser-host.test.mjs`.
- `bin/run.mjs` - the `friday-e2e` CLI: `run [spec...]` / `run --changed` / `doctor`; exit code 1 on any failed flow, 2 when there was nothing to run, so either can be a stage's check command.
- `fixtures/voice/` - recorded WAV fixtures (`background.wav`, `echo.wav`, `request.wav`, `wake-request.wav`) the voice harness plays back.

**`marketplace-registry/`**
- `index.json` - the published list: `id`, `name`, `description`, `author`, `tags`, `version`, `file` per entry.
- `workflows/*.yaml` - the published workflow definitions (`bugfix.yaml`, `feature.yaml`, `quickfix.yaml`, `refactor.yaml`, `dependency-upgrade.yaml`, `release-prep.yaml`, `docs.yaml`), in the same `WorkflowDef` YAML shape `workflow-schema.ts` validates.

**`e2e/friday/`**
- Friday's own recorded product flows (`*.spec.mjs`), one per feature under test (`profile-dropdown.spec.mjs`, `verify-stage-universal.spec.mjs`, `task-composer-add-note.spec.mjs`, `assistant-overlay.spec.mjs`, and more) - what `services/generateEvidence.ts`/`reverify.ts` replay instead of running a fresh agent when a branch already carries them.

**Root and per-package `CLAUDE.md`**
- `CLAUDE.md` - the root instructions for agents that build Friday: the four pre-finish checks, the rules that are easy to violate, the live instance note; points at `docs/map/README.md` first and `docs/architecture.md` second, rather than holding that detail itself.
- `docs/architecture.md` - what the map does not cover: packages and scripts, the boot sequence, request validation and auth, the migration system's rules, testing conventions; trimmed to that once the map itself took over describing each area's files (was 574 lines, now 137, pointing at the map for structure).
- `docs/code-map-plan.md` - the decisions plan behind the committed code map (`docs/map/`): the header shape (`covers`/`synced`), the staleness rule (`stale.ts`), and the three triggers that keep it fresh - the in-PR refresh (`finalize.ts`), the post-merge catch-up (`pr-watch.ts`/`bulkMerge.ts`), and first-time bootstrap.
- `packages/server/CLAUDE.md` - the rules specific to `@friday/server` (routes vs services, migrations, `rows.ts`, `emitState` scope, fixtures).
- `packages/web/CLAUDE.md` - the rules specific to `@friday/web` (`toastError`, `userEvent`, file size/barrels, shared types via `./api`).
- `packages/shared/CLAUDE.md` - the rules specific to `@friday/shared` (declare once, no runtime code, option-list constants).

## How it fits

`packages/desktop` bundles `packages/web`'s build and `packages/server`'s compiled output; it imports neither package's source directly, only their build artifacts (`npm run build`/`build:server` must run first).
`packages/e2e` is invoked by a verification stage inside a run's worktree (via the `friday-e2e` PATH shim, `server-integrations.md`'s `toolShims.ts`) and read back by `services/evidence.ts`/`liveFrames.ts`; it has its own small test suite and is not part of the server/web `npm test` run. `@friday/server` also depends on it directly, importing `@friday/e2e/changed` from `services/reverify.ts`.
`marketplace-registry/` is fetched by `server-integrations.md`'s `marketplace.ts`, which only ever reads from it - publishing is a pull request to that repository, not an API call from Friday.
`e2e/friday/` is read by the server the same way any other repository's own `e2e/friday/` would be, since Friday verifies itself with the same mechanism it gives every project.

## Rules

- `packages/desktop` ships a bundle, never source - `bundle-server.mjs` fails loudly if `packages/server/dist` is missing rather than silently bundling something stale.
- `preload.ts` is the only bridge between the web app and Electron APIs; the web app must never assume `window.friday` exists and must feature-detect it.
- A `marketplace-registry/workflows/*.yaml` entry is reviewed like any other pull request to that repository before it is live for every Friday instance - Friday's own server never writes to the registry.
- An `e2e/friday/*.spec.mjs` flow's default export takes `{ flow }`; a step that throws fails the whole flow and stops the remaining steps, which is what the manifest's status and the check command's exit code are built from.
