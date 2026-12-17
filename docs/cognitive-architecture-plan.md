# Cognitive architecture plan: Friday operates the computer, remembers, and learns procedures

The "FRIDAY AI Cognitive Architecture and Product Specification" (version 1.1) describes a personal assistant that talks, remembers across sessions, plans multi-step work, operates the computer in a closed observe-act-verify loop, asks before anything risky, and turns successful work into reusable skills.
This plan maps that specification onto the Friday that exists today and lists what has to be built, in the order it can land.

It was written on 2026-09-30 against `main` at ffbe763, after the plan-docs program and the task-tabs program merged.
About half of the specification is already shipped in this repository, mostly under `docs/assistant-plan.md` (the voice assistant) and `docs/memory-plan.md` (retrieval and lessons).
The other half is four things Friday does not have: hands on the computer, a tool registry with a risk policy, structured memory and goals for the assistant itself, and versioned skills that improve with use.

The decision this plan is built on: **integrate, do not start a second product.**
A separate product would rebuild the voice stack, the memory and lessons machinery, auth, the desktop shell, the built-in agent settings and the schema, and the specification's own Phase 1 roadmap lists ten items of which Friday already ships six.
The one carve-out is that the OS automation itself lives in its own package with a narrow interface, so it can move into the per-machine daemon that `docs/productization-plan.md` describes without touching the server.

## Status

Built on branch `friday/cognitive` on 2026-10-01.
Phases 0 to 4 are implemented, each step reviewed before the next landed, with migrations `0068-assistant-jobs` to `0074-skill-versions`.
Phase 5, the sandbox pass, has not been run as designed; what was proven is listed below.
The sections after this one are the record of what was asked, corrected where the build differs; this block says what shipped.

Proven on this machine against a scratch server:

- The Notepad job ran to `done` with no confirmation at about 22 cents, 24 tool calls, and the file verified.
- A medium-risk clipboard step held under the "ask" policy, was confirmed, and the same session resumed and finished.
- A stop through the stop-token route halted a running job in under 200 ms; the next job a person starts clears the stop.
- Calculator opened and closed through the Store-app fallback in `app.open`.
- The headless browser host test passes.
- The Windows host test, gated by `FRIDAY_COMPUTER_TESTS=1`, passes.

Not yet verified:

- The desktop hotkey and the spoken stop, because the desktop shell was not rebuilt from this branch.
- A voice-driven run end to end.
- The skill learner on a real job.
- The macOS and Linux hosts do not exist.

Each phase has an exit criterion.
A phase is not done until its criterion holds.
Each numbered step is meant to be one pull request that lands green on its own.

## The principle

In the specification's words, the LLM is one reasoning component inside a larger cognitive system, not the entire brain.
Applied to Friday:

- The talk brain stays fast and tool-less.
  A voice turn answers in a sentence, acts on the board, or hands a goal to an operator.
  Simple requests stay simple.
- An operator is a separate agent session with tools, a budget, a job row, and a trace.
  It observes, acts, observes again, verifies, and reports.
  It never runs inside the voice turn.
- Deterministic software owns execution, permissions, logging and state.
  The model chooses a tool; the server decides whether it may run, runs it, records it, and returns what happened.
- Every tool call is a row.
  Every decision the server makes for a person, allowing a medium-risk call or refusing a high-risk one, is on that row with the reason.
- The stop does not depend on the reasoning loop.
  A global hotkey, a button, and the word "stop" each halt every tool before it runs and kill the operator, whatever the model is doing.
- Memory is retrieved, not injected, exactly as `docs/memory-plan.md` decided for runs.
  The assistant's memories, goals and skills reach a prompt only when they match the situation, under a budget.
- Skills are how repeated experience lowers future reasoning cost.
  A job that succeeded becomes a procedure the next job reads instead of rediscovering.

## Where the code stands today

Read `docs/assistant-plan.md` and `docs/voice-fix-plan.md` first for the voice assistant, and `docs/memory-plan.md` for lessons and retrieval.
Everything below is what exists on `main` at ffbe763.

### The talk brain

`services/assistant.ts` (2509 lines) is the assistant's brain.
`say(user, text, ctx, screen, stream)` runs at most two passes per turn: a talk pass and, when the model asked a `query`, a lookup pass that pastes the answer back.
The reply is prose followed by one `FRIDAY_ASSIST {"say","actions","done"}` line, parsed by `parseReply()` through `util.ts`'s `parseMarker`.
Actions are declared three times that must stay in sync: one zod object per action (lines 774-854), the `catalogue()` text the model reads (line 625), and the `execute()` switch (line 1000).
There are twenty-one action types; they act only on Friday's own data and UI.

The brain has three drivers, tried in order: the Anthropic API when `anthropic_api_key` is set (`apiTurn`, no tools, `max_tokens` 700, stateless over the last fourteen turns), a warm Claude Code process per user and pass (`warmClaude.ts`, `noMcp: true`, `allowedTools: []`), and a cold `runClaude` call that resumes `assistant_sessions.claude_session_id`.
Models come from `builtinAgents.ts`: `assistant_talk` (haiku, low) and `assistant_query` (sonnet, low).

Confirmation is prompt-only.
The "How to behave" section says destructive things "need the person to have said so clearly", and the catalogue marks `delete_task`, `stop_all`, `delete_whiteboard` and `discard_draft` as "only after an explicit confirmation".
Nothing in `execute()` checks that.
The one structural guard is `click`: only a label the browser reported in `ctx.clickables` can be pressed, and `clickables.ts` never reports a destructive label.

### Eyes, but no hands

`look_at_screen` is the only way the assistant touches the machine.
The server returns `needs_screen`, the desktop shell's `captureScreen()` (`packages/desktop/src/main.ts` line 409) returns a JPEG of the primary display scaled to 1568 pixels, and the turn is sent again with the picture.
The capture carries no display bounds and no scale, so nothing could click on it.
Every prompt says so: "Friday sees the screen, it never touches it."

The desktop package has no automation dependency of any kind.
Electron is pinned at 44.1.1, the server runs as a `utilityProcess` bundled by esbuild into one file (`scripts/bundle-server.mjs`), and `electron-builder.yml` unpacks no native modules.
A native addon such as nut.js would need `asarUnpack`, `electron-rebuild`, and a second build for every Electron bump.
This plan avoids native addons entirely.

Process spawning is well trodden: `claude.ts`, `warmClaude.ts`, `appUnderTest.ts`, `desktopApp.ts`, `setup/jobs.ts`, `tunnel.ts` and `runner/checks.ts` all spawn children, and `setup/steps.ts` already builds PowerShell commands for machine setup.
`docs/` records that Friday never opens a console window; every spawn is hidden.

### Tools reach agents through MCP already

`claude.ts`'s `ClaudeOptions.mcp` takes `{ configFile, allowedTools, disallowedTools }` and passes `--mcp-config` plus `--strict-mcp-config`; `services/mcp.ts` writes such a file per project (`writeConfigFile`) and `runner/stage.ts` hands it to a stage.
`docs/video-plan.md` specifies the pattern this plan reuses for its own tool server: a dependency-free Node script in `packages/server/bin/`, a per-run token on the row, and a route mounted before `requireAuth` that authenticates by that token.
`toolShims.ts` shows how such a script is launched with `process.execPath`.

### Memory, lessons, habits

The `lessons` table carries confidence, `times_seen`/`helped`/`failed`/`injected`/`applied`, `last_used_at`, provenance, status and a category.
`learning/ranking.ts`'s `scoreLesson` and `selectLessons` rank lessons for a stage; `reinforcement.ts`'s `reinforce`, `demote` and `decay` move confidence and retire the unused; `learning/types.ts` has `tokenize`, `jaccard` and `fingerprint`.
`memorySelect.ts`'s `selectUnits(units, text, budget)` picks whole bullets from the markdown tiers by token overlap under a budget.
All of that is reusable as is for a new kind of memory.

The assistant already has one memory of its own: `tier = 'assistant'` lessons, written only by `habits.ts` from corrections ("no, the other one") and read back by `habits.lessonsBlock(user)` into every turn, at most ten.
There is no episodic memory, no preference that did not start as a correction, no goal, and no procedure.
`query memory` reads the three markdown tiers and not the assistant tier.

### Planning, verification and learning exist for code

The runner already is the specification's planner and closed loop, for one domain.
A stage runs attempts, check rounds and an independent judge (`runner/checks.ts`), a post-mortem writes structured lessons, reflection runs after every run, and Autopilot's counter agent decides gates with `MAX_STEERS_PER_STAGE` and a park rule.
None of it applies to a goal that is not a task on a board.

### Events, jobs, sweeps

Runs write one JSONL per run (`runner/events.ts`'s `emitRunEvent`) mirrored onto the SSE bus; `sse.ts` delivers `state`, `run_event`, `chat_event`, `plan_event` and `draft_event`, filtered by project membership.
There is no user-scoped event: every delivery filter is `canSee(project_id)`.
Background work is `startSweep()`/`stopSweep()` pairs with an unref'd `setInterval` (`scheduler.ts`, `pr-watch.ts`, `doctor.ts`), started in `index.ts` and stopped on shutdown.
`learning.decay()` runs once at boot, not on a timer.

## What the specification asks for, and where each part lands

| Specification | Today | This plan |
|---|---|---|
| 5. Voice pipeline, barge-in, chat sharing the brain | Shipped | Nothing |
| 6.1 Self model | A prompt section in `firstPrompt` | Nothing; a table is premature until multi-device sync exists |
| 6.2 Working memory | The session, the snapshot, `idleRecap` | A job summary joins the snapshot (Phase 1) |
| 6.3 Long-term memory: semantic, episodic, preference, relationship | Assistant-tier lessons from corrections only | `assistant_memories` with kinds, importance, use counts, decay (Phase 3) |
| 6.3 Goal memory, 15. goals with priority, deadline, next action | None | `assistant_goals` (Phase 3) |
| 6.3 Procedural memory, 8. skills with versions, 19. learning level 3 | None | `skills` and `skill_versions`, a learner agent (Phase 4) |
| 7. Retrieval, ranking, budget, decay | Shipped for lessons and markdown tiers | Reused for memories and skills |
| 9. Computer control, closed loop, vision only when needed | Read-only screenshot | The Windows host, the tools, the operator (Phase 1) |
| 10. Tool architecture, structured tools | Twenty-one hard-coded actions | The registry and the MCP shim (Phases 0 and 1) |
| 11. Agent loop with recover and retry | The runner, for code | The operator job with one model escalation (Phase 1) |
| 12. Planning | Whiteboard and umbrella tasks, for code | The operator plans inside its session; goals hold the long view (Phases 1 and 3) |
| 13. Intelligence levels 0 to 3 | Rungs for runs, `runAs()` for housekeeping | Level 0 is the registry; talk, operate and operate-deep keys (Phase 1) |
| 14. Minimal context | Shipped for runs | The operator prompt is built the same way (Phase 1) |
| 16. Metacognition | None as a component | The job result marker names what was verified and what was assumed (Phase 1) |
| 17. Risk tiers, confirmation, emergency stop | Prompt-only, per-run cancel | The policy, the confirmation flow, the stop (Phase 0) |
| 18. PostgreSQL plus vector | SQLite, lexical ranking by decision | Unchanged; see Decisions |
| 20. Event architecture | Per-run JSONL and SSE | Per-job JSONL and a user-scoped `job_event` (Phase 1) |
| 21. Background intelligence | Boot-time decay, no consolidation | The memory sweep (Phase 3) and the learner (Phase 4) |
| 9. Browser control | Playwright in `packages/e2e`, for verification | The browser host (Phase 2) |

## Decisions

Made for this plan, with the reason:

- **Two brains, not one.**
  The talk brain keeps its tool-less warm process and its sub-two-second turn.
  An `operate` action starts an operator job in its own Claude Code session with tools.
  Putting tools on the talk brain would make every turn pay for MCP start-up and would run the closed loop inside a voice turn that has to finish in seconds.
- **Tools reach the model through MCP, not through a bigger action catalogue.**
  The catalogue is a one-shot list the browser executes after the turn; a closed loop needs the model to see the result of one call before it chooses the next.
  Claude Code already speaks MCP and `claude.ts` already passes a config file, so the operator gets a Friday-hosted MCP server and nothing else.
- **No native addons.**
  The Windows host is one long-lived hidden PowerShell process reading JSON lines, using `user32` through `Add-Type` for input, `UIAutomationClient` for the accessibility tree, and `System.Drawing` for screenshots.
  Nothing to rebuild per Electron version, nothing to unpack from the asar, and it runs whether the server is the desktop's `utilityProcess` or `npm start`.
  macOS and Linux hosts are the same protocol with a different script, later.
- **The accessibility tree first, the screenshot second.**
  Reading a window's controls by name and bounds is deterministic, cheap, and exact; a screenshot is for what the tree cannot say.
  This is the specification's own "invoke vision only when visual interpretation is actually necessary".
- **Risk is a property of the tool, escalated by the target.**
  Each tool declares `low`, `medium` or `high`.
  A click or a key press is low by tool, but the policy reads the control under the pointer from the tree and escalates to `high` when its name matches the destructive pattern `clickables.ts` already uses (send, delete, pay, buy, submit, purchase, remove, uninstall, format, and the like).
  That makes "click Send" ask and "click Cancel" not, without the model having to be honest about it.
- **Confirmation is a second turn, not a blocked tool call.**
  A call the policy holds returns `needs_confirmation` to the model, the job parks as `waiting`, the panel shows what Friday is about to do, and a "yes" (spoken or pressed) resumes the same session.
  Blocking inside the call would hold the MCP request open across a voice exchange and would die with any timeout.
- **The stop is a flag the server checks before every call, plus a kill.**
  The desktop shell reaches it without the renderer, through a per-boot stop token the server writes to its data directory.
  A stop halts every job of every user on that machine; it is not a per-job cancel, and the next job a person starts clears it.
- **A job is its own table, not a task.**
  A task is a ticket on a board with a workflow and a PR; an operator job is one person's goal on one machine with a tool trace.
  Reusing `runs` would drag worktrees, stages and the scheduler into a thing that has none of them.
- **Memories extend the lessons model, in a new table.**
  `lessons` are rules with a situation and a symptom; a memory is a fact, a preference, an episode or a relationship with an importance.
  The ranking, decay and dedup functions are reused; the columns are not, because half of them would be meaningless.
- **Skills are markdown procedures with versions, in the database.**
  The operator reads the ones that match its goal, the learner proposes the next version, a person accepts it.
  They are exported with the rest of memory by portability.
  Writing them as Claude Code skill folders was considered and dropped: the operator does not run in a project worktree, so nothing would load them.
- **Storage stays SQLite and ranking stays lexical.**
  The specification recommends PostgreSQL with vector search; `docs/productization-plan.md` already owns the move to Postgres, and `docs/memory-plan.md` decided that token overlap over a few hundred entries is enough until shown otherwise.
  Nothing here needs either.
- **Migration ids are taken when a step lands.**
  The video and autopilot programs are in flight in other worktrees and may take `0055` onward first.
  This plan names its migrations by slug and takes the next free id at landing, in the order listed under each phase.

Still open, with the recommendation first:

- **Whether a medium-risk call runs without asking by default.**
  Recommended: yes, with one setting per person to flip it, because "modify file" and "change settings" are most of what an operator does and asking each time makes it unusable.
  High-risk always asks.
- **Whether the operator may run terminal commands at all.**
  Recommended: yes as a `high` tool, because "install this package" and "run the tests" are half of what a developer asks for, and `high` means it asks every time.
- **Whether skills learned on one machine are shared across an instance.**
  Recommended: a skill belongs to the person who taught it and is visible to no one else until a "share" flag exists, because a procedure often names their folders and accounts.

## Design

### The two brains

The talk brain gains five actions and loses nothing.

- `operate {goal, project_id?}` starts a job with the words the person used, and says "On it" or the like.
  The brain is told to use it for anything that needs the computer, a browser, files, or more than one step, and never for what the catalogue already does.
- `confirm_action {confirmation_id}` and `deny_action {confirmation_id}` answer a parked job.
  The snapshot lists a waiting confirmation with its id and what it would do, so "yes" and "no, leave it" resolve without a lookup.
- `stop_job {job_id?}` stops the person's running job.
- `query jobs` reads the last jobs with their summaries, and `query job {job_id}` reads one trace.

The snapshot gets one block, `Jobs`, with the running job's last step, the waiting confirmation if any, and the last finished job's one-line summary.
The operator's summary is what the specification calls restoring working memory: "continue where we left off" is answered from it.

The operator is `services/computer/jobs.ts`.
`startJob(user, goal, ctx)` inserts an `assistant_jobs` row with a random token, writes the MCP config file for that job, builds the operator prompt, and calls `runClaude` with `cwd: DATA_DIR`, `allowedTools: []` (no built-in tools), `mcp: { configFile, allowedTools: ['mcp__friday'] }`, `maxTurns: 60`, `timeoutMs: 10 minutes`, `permissionMode: 'default'`, the `assistant_operate` model, and `onEvent` wired to the job's JSONL and the bus.
`resumeJob(job, message)` calls `runClaude` again with `resume: job.claude_session_id` and the message, which is how a confirmation, a denial, or a person's typed hint reaches a parked session.
`finishJob` parses `FRIDAY_JOB_RESULT {"status":"done"|"failed"|"needs_person","summary":"...","verified":["..."],"assumed":["..."],"learned":["..."]}` and stores the summary; a result with no marker is `failed` with the last text as the summary.
A `failed` result that carries an explicit failed marker at attempt 1, and which ran on `assistant_operate`, is retried once on `assistant_operate_deep` with the first attempt's summary in the prompt, the way `runner/checks.ts` escalates a model once (as built; the first design matched text naming being stuck).
`JobStatus` also has `needs_person`, and a confirmation's verdict has a `used` value once exactly one call has consumed it.
A confirmation that arrives while the first process is still finishing is recorded and held until that segment settles, because the segment's end stores the session id (the init event carries it early); the job stays `waiting` until the resume actually starts.

The operator prompt, in `services/computer/operatorPrompt.ts`, is built like a stage prompt: who the person is, the goal in their words, the active goals that match it, the skills that match it (Phase 4), the memories that match it (Phase 3), the rules, and the result format.
The rules are the specification's: take a tree or a screenshot before the first action and after every action that changes the screen; prefer `ui.tree` and `ui.find` to a screenshot; never click a coordinate you did not read from the current tree or screenshot; verify the outcome before reporting done; when a call returns `needs_confirmation`, say what you were about to do and end the turn; when you cannot proceed, end with `needs_person` and say why.

### The tool registry and the risk policy

`services/computer/registry.ts` holds `ToolDef`:

```ts
interface ToolDef<I> {
  name: string;               // 'screen.shot', 'mouse.click', ...
  description: string;        // what the model reads
  risk: 'low' | 'medium' | 'high';
  input: z.ZodType<I>;
  jsonSchema: JsonSchema;     // the same shape, for tools/list
  run(input: I, job: JobContext): Promise<ToolResult>;
}
interface ToolResult { text: string; image?: { data: string; mediaType: 'image/jpeg' | 'image/png' } }
```

`register(def)`, `list()`, and `get(name)` are the whole surface.
A tool may also compute its risk from its input (`riskOf`), which is how `app.open` with arguments, a write of a script file and `shift+delete` become high.
Tools live one file per family under `services/computer/tools/`.

`services/computer/policy.ts` has one function, `decide(tool, input, job): Decision`, where `Decision` is `{ allow: true } | { allow: false, reason: string } | { confirm: true, summary: string }`.
It reads the person's policy from the setting `computer_policy` (`{"medium":"auto"|"ask"}`, default `auto`), applies the destructive-target escalation for `mouse.click`, `keyboard.press` with Enter on a focused button, and `browser.click`, and refuses outright when the stop flag is set or the job is not `running`.
Its tests are table-driven: tool, input, policy, tree snapshot, expected decision.

`services/computer/audit.ts` writes `tool_executions`: `begin(job, tool, input, decision)` returns the row id, `end(id, result | error, durationMs)` closes it.
Input is stored as JSON with anything that looks like a secret redacted through `util.ts`'s `redactSecrets`, and an image result is stored as a file path under `DATA_DIR/assistant/jobs/<job>/`, not inline.

### The call path

`packages/server/bin/friday-computer-mcp.mjs` is the MCP server the operator's Claude Code process spawns.
It is dependency-free, speaks newline-delimited JSON-RPC over stdio, and implements `initialize`, `notifications/initialized`, `ping`, `tools/list` and `tools/call`.
`tools/list` fetches `GET /api/computer/tools` so the list is always the registry's; `tools/call` posts `POST /api/computer/call {name, arguments}` and returns the server's `content` array (a text block and, when present, an image block) with `isError` set on refusal or failure.
It reads `FRIDAY_API_URL` and `FRIDAY_JOB_TOKEN` from its environment, which the job's MCP config file sets.

`routes/computer.ts` mounts before `requireAuth`, like the auth router, and authenticates `tools` and `call` by the job token against a job in `running` or `waiting` state.
`call` runs `policy.decide`, then either the tool through `audit`, or returns `{ needs_confirmation: id, summary }` after inserting the confirmation and parking the job, or returns `{ refused: reason }`.
Every response also goes out as a `job_event` so the panel shows the row as it happens.
The session-authenticated routes on the same router are `POST /api/computer/jobs` (start), `GET /api/computer/jobs` and `GET /api/computer/jobs/:id`, `POST /api/computer/jobs/:id/confirm`, `.../deny`, `.../stop`, `.../say` (a typed hint to a parked job; it landed in step 1e, not 0d), and `POST /api/computer/stop` (everything).

### The stop

`services/computer/stop.ts` holds `halt(reason)`, `clear()`, and `halted(): string | null`.
`halt` sets the flag, marks every `running` or `waiting` job `stopped`, kills each job's process tree through `claude.ts`'s `killTree`, kills the desktop and browser host processes (the browser host's whole tree, so its Chromium children go too; the desktop host alone, so apps the operator opened stay), has a fresh host release any held key and mouse button, and emits `job_event` for each.
`policy.decide` refuses while the flag is set; `startJob` clears it, so the next "Friday, do X" starts clean and a stop never has to be undone by hand.

Three ways in:

- The desktop shell registers `CommandOrControl+Alt+Space` beside the existing talk hotkey and calls `POST /api/computer/stop` directly with the stop token, which the server writes to `DATA_DIR/assistant/stop-token` at boot and the shell reads from `FRIDAY_DATA_DIR`.
  When the shell did not start the server (a dev server was already healthy) it sends `friday:assistant {action:'stop'}` to the renderer, which posts with its session.
  Both paths run; the first to land wins and the second is a no-op.
- A Stop button in the voice HUD and the chat panel whenever a job is running, with the same call.
- The word "stop" (or "Friday stop", "halt", "cancel that") heard while a job is running is handled in the browser before any turn is sent, through `turns.ts`'s classifier, and posts the stop.
  That keeps the stop off the brain's latency entirely.

### The host processes

`packages/computer` is a new workspace package, `@friday/computer`, with no runtime dependencies and Node 22.
It defines the host protocol and the Windows host; the server imports it and the desktop bundle inlines it like any other server dependency.

The protocol is one JSON object per line each way.
A request is `{ id, op, args }`; a reply is `{ id, ok: true, result }` or `{ id, ok: false, error }`; the host writes `{ event: 'ready', platform, displays }` on start.
`HostProcess` in `src/host.ts` spawns the host hidden, numbers requests, times each out (5 seconds for a screenshot, 15 for anything else), restarts a dead host at most three times a minute, and exposes `call(op, args)`.

The Windows host is `src/windows/host.ps1`, embedded in `src/windows/script.ts` as a string so nothing has to be shipped as a resource, and started as `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File <script>` with the script written under the data directory and `windowsHide: true` (as built; `-Command -` with the script on stdin was the first design).
It calls `SetProcessDPIAware()` first so every coordinate is a physical pixel.
The host speaks physical pixels only; the server's tools convert to and from the view space of the primary screenshot through `services/computer/view.ts`, so the model sees one coordinate space (as built; the first design had the host return bounds in screenshot space).
It answers these ops:

| Op | What it does | Risk of the tool that wraps it |
|---|---|---|
| `screen.shot {display?}` | `CopyFromScreen` of one display, scaled to a 1568 pixel long edge, JPEG at quality 70, returned with the scale and the display's bounds | low |
| `ui.tree {window?, depth?, max?}` | Walks the foreground (or named) window's UI Automation tree: control type, name, automation id, bounds in screenshot space, enabled, focused, value; at most 400 nodes, rendered as an indented list | low |
| `ui.find {text, role?}` | The nodes whose name contains the text, with bounds | low |
| `mouse.move {x,y}`, `mouse.click {x,y,button,count}`, `mouse.scroll {x,y,dy}` | `SendInput` after converting screenshot-space coordinates back through the scale | low, escalated by target |
| `keyboard.type {text}` | `SendInput` with `KEYEVENTF_UNICODE` | low |
| `keyboard.press {keys}` | A chord such as `ctrl+s` or `alt+f4` by virtual key code | low, escalated by target |
| `window.list` | Visible top-level windows: handle, title, process name, bounds, foreground | low |
| `window.focus {handle}` | `ShowWindow` restore then `SetForegroundWindow` | low |
| `app.open {name, args?}` | `Start-Process` of a name on the PATH, a Start Menu entry, or a path | low |
| `clipboard.get`, `clipboard.set {text}` | `Get-Clipboard`, `Set-Clipboard` | low, medium |
| `release` | Releases every key and mouse button the host pressed | used by the stop |

Two families do not go through the host because Node does them better.
`fs.list`, `fs.read` (low), `fs.write`, `fs.move` (medium) and `fs.delete` (high) work under per-role roots and refuse a path outside them, the way `worktreeGuard.ts` refuses a write outside a stage's worktree: an instance owner gets the home directory and every project folder, an admin the folders of the projects they belong to, a member only their own projects.
A deny list is checked after the root check and refuses secret and startup folders (`.ssh`, `.claude`, `.aws`, the data, memory and checkout folders, browser profiles, the Startup folder) with 403.
`system.exec {command, cwd?}` (high) spawns hidden with a 60 second timeout and returns the last 4000 characters of output.

A host for macOS (`osascript` and the accessibility API) and Linux (`xdotool` and AT-SPI) is the same protocol with a different script, listed under Later.
`HostProcess` on an unsupported platform reports `unsupported`, every tool's `run` returns that as text, and the catalogue line for `operate` says the computer cannot be operated from this machine.

### Jobs and their events

Every job writes `DATA_DIR/assistant/jobs/job-<id>.jsonl` through an `emitJobEvent(job, event)` cut from `runner/events.ts`'s `emitRunEvent` shape, and emits `job_event` on the bus.
`shared/src/events.ts` gains `JobEventMessage { type: 'job_event'; job_id: number; user_id: number; event: RunEvent }`, and `sse.ts` delivers it only to connections whose user is `user_id`, the first user-scoped event in the app.
The web receives it through `live.ts`'s `useLiveEvent`, not through window events (as built; the first design re-broadcast it as `friday:job_event`).

The events are the ones `claudeStreamEvents.ts` already produces (`text_delta`, tool use, tool result) plus `tool_call` (name, risk, decision, input summary), `tool_result` (ok, text summary, image path), `confirmation` (id, summary), `status` (running, waiting, done, failed, stopped), and `summary`.

### Assistant memory

`assistant_memories` holds one memory per row: `kind` (`fact`, `preference`, `episode`, `relationship`), `text`, `keywords` (JSON), `importance` (0 to 1), `confidence`, `times_used`, `last_used_at`, `source` (`turn`, `job`, `human`), `source_id`, `status`, and the usual timestamps, owned by a `user_id`.

`services/assistantMemory.ts`:

- `recall(userId, text, budget): Memory[]` scores active memories by `jaccard(tokenize(text), keywords ∪ tokenize(memory.text))` plus `importance` and a recency term, and fills the budget with whole entries in score order, the way `memorySelect.ts`'s `selectUnits` does.
  The talk brain gets 600 characters of it in the per-turn message beside the habits block; the operator gets 1500 in its prompt.
- `form(userId, source, transcript)` runs the `memory_former` built-in agent (haiku) over a finished session's turns or a finished job's summary and asks for `FRIDAY_MEMORIES {"memories":[{"kind","text","keywords","importance"}]}` with the standing instruction that most sessions yield nothing.
  Each candidate is compared with every active memory of the same kind by `jaccard` over text; above 0.6 the existing row's `importance` rises by 0.1 and `times_used` by one instead of a new row.
  It runs from `endSession` and from `finishJob`, never inside a turn.
- `touch(ids)` bumps `times_used` and `last_used_at` for what a turn or job carried, called where `habits.reinforce` is called today.
- `decay()` lowers `importance` by 0.05 for every 30 days unused and retires below 0.15, exempting `source = 'human'`, on a daily sweep started in `index.ts`; the same sweep calls `learning.decay()` so that stops being boot-only.
- `remember(userId, text)` and `forget(id)` back two new talk actions, `remember {text}` and `forget {memory_id}`, and the Memory page's new list.

`query memory` gains `tier: 'assistant'`, which reads memories and habits together.

### Goals

`assistant_goals` holds `title`, `status` (`active`, `paused`, `done`), `priority` (1 to 4), `deadline`, `next_action`, `notes`, optional `project_id` and `task_id`, and timestamps, per `user_id`.
`services/goals.ts` is thin: `list`, `create`, `update`, `finish`.
The talk brain gets `set_goal {title, priority?, deadline?}`, `update_goal {goal_id, next_action?, status?, notes?}` and `finish_goal {goal_id}`, the snapshot lists active goals as one line each, and the operator prompt carries the goals whose title or notes overlap the job's goal so "continue my Near Me work" resolves to what was being worked on.
An operator that finishes a job may set `next_action` on the goal it was serving, through a `goals.update` tool (medium).

### Skills and learning

`skills` holds `name`, `description`, `keywords` (JSON), `body` (markdown), `version`, `status` (`active`, `retired`), `times_used`, `times_succeeded`, `times_failed`, timestamps, per `user_id`.
`skill_versions` holds every body a skill ever had: `skill_id`, `version`, `body`, `reason`, `source` (`learner`, `human`), `status` (`proposed`, `accepted`, `rejected`), `job_id`, timestamps.

`services/skills.ts`:

- `match(userId, goal, k = 3)` ranks active skills by `jaccard` over name, description and keywords against the goal and returns the top `k`.
  The operator prompt renders them under "Procedures you know" with the body in full, and the tool `skills.load {name}` (low) returns any other skill's body on demand.
- `used(skillIds, jobId, outcome)` bumps the counters when a job that carried a skill ends.
- `propose(job)` runs the `skill_learner` built-in agent (sonnet) over a finished job's trace when the job ran at least four tool calls and either matched no skill and succeeded, or matched one and the trace deviated from its body.
  It asks for `FRIDAY_SKILL {"name","description","keywords","body","reason"}` and inserts a `proposed` version, new skill or next version, and emits `state`.
- `accept(versionId)` and `reject(versionId)` make it the skill's body or drop it.
  A proposal is shown on the Memory page's Skills tab and in the panel as a chip after the job's summary, and "yes, remember how to do that" resolves it through `accept_skill {version_id}`.
  The setting `skills_auto_accept` (default off) applies proposals without asking.

This is the specification's three levels of learning: `assistant_memories` says what happened, the counters say what usually works, and a `skill_versions` row says how to do it next time.

### Model routing

The talk brain is the router.
Its prompt says: answer directly when you can; use a catalogue action for anything the app does; use `operate` for anything that needs the computer, a browser, files, or several steps.
That is level 1 deciding between level 0 and levels 2 and 3, with no extra call.

Four built-in agent keys join `BUILTIN_AGENTS` and the shared `BuiltinAgentKey` union:

| Key | Label | Default |
|---|---|---|
| `assistant_operate` | Voice assistant, operating the computer | sonnet, medium |
| `assistant_operate_deep` | Voice assistant, operating (second attempt) | opus, high |
| `memory_former` | Assistant memory formation | haiku, low |
| `skill_learner` | Skill learning | sonnet, medium |

All four are chosen through `runAs(key)` and appear in the Settings Built-in agents section with no UI change.

### Schema

Every table below is added to `SCHEMA` in `db/schema.ts` and as a migration with the same DDL, and gets a row interface, a `TABLES` entry and a `TableRows` entry in `db/rows.ts`.

```sql
CREATE TABLE IF NOT EXISTS assistant_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id INTEGER REFERENCES assistant_sessions(id) ON DELETE SET NULL,
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  goal TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  token TEXT,
  claude_session_id TEXT,
  pid INTEGER,
  model TEXT NOT NULL DEFAULT '',
  attempt INTEGER NOT NULL DEFAULT 1,
  summary TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '{}',
  skills_used TEXT NOT NULL DEFAULT '[]',
  memories_used TEXT NOT NULL DEFAULT '[]',
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_assistant_jobs_user ON assistant_jobs(user_id, status);

CREATE TABLE IF NOT EXISTS tool_executions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES assistant_jobs(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  risk TEXT NOT NULL,
  decision TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  input TEXT NOT NULL DEFAULT '{}',
  output TEXT NOT NULL DEFAULT '',
  image_path TEXT,
  ok INTEGER,
  duration_ms INTEGER,
  confirmation_id INTEGER,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tool_executions_job ON tool_executions(job_id);

CREATE TABLE IF NOT EXISTS tool_confirmations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES assistant_jobs(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  input TEXT NOT NULL DEFAULT '{}',
  summary TEXT NOT NULL,
  verdict TEXT NOT NULL DEFAULT 'pending',
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE TABLE IF NOT EXISTS assistant_memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',
  importance REAL NOT NULL DEFAULT 0.5,
  confidence REAL NOT NULL DEFAULT 0.6,
  times_used INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'turn',
  source_id INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assistant_memories_user ON assistant_memories(user_id, status);

CREATE TABLE IF NOT EXISTS assistant_goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  priority INTEGER NOT NULL DEFAULT 2,
  deadline TEXT,
  next_action TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_assistant_goals_user ON assistant_goals(user_id, status);

CREATE TABLE IF NOT EXISTS skills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  keywords TEXT NOT NULL DEFAULT '[]',
  body TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  times_used INTEGER NOT NULL DEFAULT 0,
  times_succeeded INTEGER NOT NULL DEFAULT 0,
  times_failed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skills_user ON skills(user_id, status);

CREATE TABLE IF NOT EXISTS skill_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  skill_id INTEGER NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  body TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'learner',
  status TEXT NOT NULL DEFAULT 'proposed',
  job_id INTEGER REFERENCES assistant_jobs(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_skill_versions_skill ON skill_versions(skill_id, version);
```

Settings keys added to `routes/system.ts`'s `SETTING_KEYS`: none.
The per-person settings (`computer_policy`, `skills_auto_accept`) are stored under `settings` as `computer_policy:<user_id>` and `skills_auto_accept:<user_id>` and read and written through `routes/computer.ts`'s `GET`/`PUT /api/computer/settings`, because `SETTING_KEYS` is instance-wide and admin-only.

## How the work is run

- One worktree, `C:/Users/Jwal/Desktop/Friday-cognitive`, on `friday/cognitive` off `main`, with `npm ci` run there.
  The main checkout serves the live instance on port 4520 and is never edited by this program.
- Steps whose files are disjoint run as parallel sonnet agents; grep sweeps, `rows.ts` entries, shared type unions and per-file edits go to haiku; steps that share a file run one after the other, or the session makes the shared edit first so the agents start from a tree that typechecks.
  The session model is kept for this plan, the review of each phase, the operator and learner prompts, and the sandbox pass.
- Agents never commit, and never run `git stash`, `checkout`, `reset`, or `clean`.
  The session runs the four checks (typecheck, lint, format:check, test) and commits one step at a time.
- Migrations ran to `0067-runs-turns` when the branch was cut (the video program took `0055` to `0067`); this plan takes `0068` onward, in the order listed under each phase.
- The Windows host is exercised by a test that is skipped unless `FRIDAY_COMPUTER_TESTS=1` and the platform is `win32`; it runs on this machine before each phase's review, never in the ordinary `npm test`.
- Nothing is pushed and no PR is opened until asked.
- `docs/map/README.md` gets a row for `packages/computer/` and a new area file `server-computer.md` with a covers prefix, in the step that creates the folder, as `CLAUDE.md` requires for a new top-level folder.

## Phase 0 - Foundations

No capability yet; every later phase lands on this.

### 0a. Schema for jobs, executions and confirmations

Migrations `assistant-jobs`, `tool-executions`, `tool-confirmations`, in that order, each with its DDL from the Schema section in both `schema.ts` and `migrations.ts`, and `AssistantJobRow`, `ToolExecutionRow`, `ToolConfirmationRow` with their `TABLES` and `TableRows` entries in `rows.ts`.
`shared/src/api.ts` gets `AssistantJob`, `ToolExecution`, `ToolConfirmation` payload types and `JobStatus`.
Model: haiku.

### 0b. The registry, the policy, the audit

`services/computer/registry.ts`, `policy.ts`, `audit.ts`, `stop.ts` and the barrel `index.ts` as designed above, with a `NullHost` in `services/computer/host.ts` that answers every op with `unsupported` so the registry can be tested without a machine.
`policy.test.ts` is the table-driven test; `audit.test.ts` proves a call is a row before it runs and a closed row after, and that a refused call is a row with `decision = 'refused'`.
Model: sonnet.

### 0c. The stop

`stop.ts` wired to `POST /api/computer/stop` in a new `routes/computer.ts` mounted in `index.ts`, the stop token written at boot to `DATA_DIR/assistant/stop-token` and accepted by that one route in place of a session, and the desktop shell's `CommandOrControl+Alt+Space` in `packages/desktop/src/main.ts` calling it with the token when `FRIDAY_DATA_DIR` is known and sending `friday:assistant {action:'stop'}` otherwise.
`AssistantProvider.tsx` handles that message by posting the stop, and `turns.ts` classifies a bare stop phrase while a job is running (Phase 1 sets that flag; here it is always false).
Model: sonnet for the server, sonnet for the shell.

### 0d. The job table's service and routes, with no operator yet

`services/computer/jobs.ts`'s `startJob`, `getJob`, `listJobs`, `confirm`, `deny`, `stopJob`, `finishJob` and `emitJobEvent`, against a `runClaude` that is injected so tests use `mockClaude()`; the session-authenticated job routes; the `job_event` SSE type in `shared/src/events.ts` and its user-scoped delivery in `sse.ts`.
`jobs.test.ts` drives a job from start to `done`, to `waiting` and back through `confirm`, to `stopped` through `stopJob`, and proves a second user's connection never receives the first user's `job_event`.
Model: sonnet.

### Exit criterion

A test-registered `high` tool called through `POST /api/computer/call` with a job token parks the job, writes a `tool_confirmations` row and a `tool_executions` row with `decision = 'confirm'`, and runs after `POST .../confirm`; `POST /api/computer/stop` with the stop token marks every job `stopped` and every later call refused; the desktop hotkey reaches that route with no renderer involved.

## Phase 1 - Hands on Windows

### 1a. The computer package and the Windows host

`packages/computer/` with `package.json` (`@friday/computer`, no dependencies, `engines.node >= 22`), `tsconfig.json` extending the base, `src/protocol.ts` (request, reply, ready event, the op names and their argument and result types), `src/host.ts` (`HostProcess`), `src/windows/script.ts` (the PowerShell script as a string) and `src/windows/index.ts` (`spawnWindowsHost()`), and `src/index.ts` (`hostForPlatform()`).
`host.test.ts` runs `HostProcess` against a fake host written in Node (`test/fake-host.mjs`) and proves numbering, timeouts and the restart cap.
`windows.test.ts` is the skipped-by-default test that runs the real script and asserts `screen.shot` returns a JPEG with a scale, `ui.tree` returns the test's own console window, and `window.list` includes it.
The root `package.json` adds the workspace and the typecheck script; `docs/map/README.md` and the new `docs/map/server-computer.md` describe the folder.
Model: session for the PowerShell script and its DPI, input and UIA details; sonnet for the Node side.

### 1b. The tools

`services/computer/tools/screen.ts`, `input.ts`, `windows.ts`, `apps.ts`, `clipboard.ts`, `fs.ts`, `system.ts`, each registering its tools with the risk from the table above, and `policy.ts`'s destructive-target escalation reading the control under the pointer through `ui.tree`.
`fs.ts`'s root check and `system.ts`'s timeout and output cap each get a test; `policy.test.ts` gains the escalation rows.
Model: sonnet, one agent per file.

### 1c. The operator

`services/computer/operatorPrompt.ts`, the `runClaude` call in `jobs.ts` with the MCP config file written per job to `DATA_DIR/assistant/jobs/mcp-<id>.json`, `packages/server/bin/friday-computer-mcp.mjs`, the token-authenticated `tools` and `call` routes, `FRIDAY_JOB_RESULT` parsing in `finishJob`, the one retry on `assistant_operate_deep`, the four built-in agent keys in `builtinAgents.ts` and the shared union, and `stripMarkers` in `runner/events.ts` learning the new marker.
`mcp.test.ts` spawns the shim against a fake HTTP server and proves `initialize`, `tools/list`, a text result, an image result and `isError` on refusal.
`jobs.test.ts` gains the escalation case and the no-marker case.
Model: session for the prompt; sonnet for the shim and the routes.

### 1d. The talk brain hands off

`assistant.ts` gains `operate`, `confirm_action`, `deny_action`, `stop_job`, `query jobs` and `query job` in all three declaration sites, the `Jobs` snapshot block, and the prompt rule that says when to operate.
`assistant.test.ts` gains one test per action.
Model: sonnet.

### 1e. The panel

`AssistantPanel.tsx` renders a job as a card under the turn that started it: the goal, one row per `tool_call` with the tool's name and summary and a check or cross, the confirmation card with Allow and Deny buttons when the job is `waiting`, the Stop button while it runs, and the summary when it ends.
`AssistantProvider.tsx` subscribes to job events through `useLiveEvent`, keeps the running job in context, and sets the flag `turns.ts` reads for the stop phrase.
`Personal.tsx` gets a "Computer control" section with the medium-risk choice, backed by `GET`/`PUT /api/computer/settings`.
Tests click Allow, Deny and Stop through `userEvent` and assert the calls.
Model: sonnet.

### 1f. The desktop bundle

`packages/desktop/scripts/bundle-server.mjs` bundles `packages/server/bin/friday-computer-mcp.mjs` beside `server.mjs`, and `electron-builder.yml` carries it as a resource; `jobs.ts` resolves the shim's path from `ROOT` in development and from the resources directory when `FRIDAY_DESKTOP=1`, the way `toolShims.ts` resolves `friday-e2e`.
Model: haiku.

### Exit criterion

On this machine, "Friday, open Notepad, type hello world, and save it on the desktop as hello.txt" runs to `done` with no confirmation, the file exists with that content, and the panel shows the tree read, the clicks, the typing, the save chord, and the verification read.
"Friday, delete hello.txt from my desktop" parks on a confirmation naming the file, runs on "yes", and reports the file gone.
`CommandOrControl+Alt+Space` pressed during either job stops it within a second, with the Notepad window left as it was.

## Phase 2 - The browser

### 2a. The browser host

`packages/e2e/src/browser-host.mjs` speaks the host protocol over stdio and drives one Playwright persistent context at `DATA_DIR/browser-profile`, launched headed with `channel: 'chrome'` when Chrome is installed and the bundled Chromium otherwise, with ops `browser.open {url}`, `browser.read` (the accessibility snapshot as an indented list, capped at 400 nodes, plus the title and URL), `browser.find {text, role?}`, `browser.click`, `browser.type` and `browser.download` (into `DATA_DIR/downloads`) addressed by role and name, `browser.press {keys}`, `browser.scroll {dy}`, `browser.back`, `browser.shot`, and `browser.tabs`.
As built, the browser is driven by roles and names through Playwright locators and the accessibility snapshot, never by coordinates, so there are no `ref` arguments; the host also has `browser.text`, `browser.focused` and `browser.tab`.
`packages/computer/src/browser.ts` spawns it with `process.execPath` as `toolShims.ts` does, hidden, and restarts it under the same cap.
Model: sonnet.

### 2b. The browser tools

`services/computer/tools/browser.ts` registers the ops as tools (`browser.download` medium, the rest low, `browser.click` and `browser.press` escalated by the target node's name), and `operatorPrompt.ts` tells the operator to prefer the browser tools over the desktop tools when the goal is on the web.
Model: sonnet.

### Exit criterion

"Friday, find the Playwright docs page on locators and read me the first paragraph" opens the browser, lands on the page, and the spoken answer is that paragraph; "Friday, submit that form" on a page with a Submit button parks on a confirmation.

## Phase 3 - Memory and goals

### 3a. Schema

Migrations `assistant-memories` and `assistant-goals`, rows, and the shared `AssistantMemory` and `AssistantGoal` payload types.
Model: haiku.

### 3b. Memory

`services/assistantMemory.ts` as designed, the `memory_former` prompt, the daily sweep in `index.ts` (which also takes over `learning.decay()`), the `remember` and `forget` actions and `query memory tier assistant` in `assistant.ts`, the recall block in the per-turn message beside the habits block, and the recall block in `operatorPrompt.ts`.
`assistantMemory.test.ts` covers recall order, the dedup bump, the decay and retirement thresholds, and the human exemption.
Model: session for the former prompt; sonnet for the rest.

### 3c. Goals

`services/goals.ts`, the three talk actions, the snapshot line, the `goals.update` tool, and the operator prompt's goals block.
Model: sonnet.

### 3d. On the page

The Memory page's Lessons tab (`pages/lessons/Lessons.tsx`), which already shows "about you", gains a Memories list (kind, text, importance, forget) and a Goals list (status, next action, done), each read through `GET /api/computer/memories` and `GET /api/computer/goals` on `routes/computer.ts`.
Model: sonnet.

### Exit criterion

After a session in which the person says their invoices live in a named folder, `endSession` produces one `fact` memory; the next day's "Friday, open my invoices folder" job carries that memory in its prompt and opens the folder without asking where; `set_goal` by voice appears on the page and in the next snapshot.

## Phase 4 - Skills

### 4a. Schema

Migrations `skills` and `skill-versions`, rows, and the shared `Skill` and `SkillVersion` payload types.
Model: haiku.

### 4b. The skill service and the learner

`services/skills.ts` as designed, the `skill_learner` prompt, `skills.load` as a tool, the "Procedures you know" block in `operatorPrompt.ts`, `skills_used` written on the job, and `propose(job)` called from `finishJob`.
`skills.test.ts` covers match ranking, the counters, the propose conditions (four calls, no match and success, or a match with deviation), and accept and reject.
Model: session for the learner prompt; sonnet for the rest.

### 4c. Accepting

The `accept_skill` and `reject_skill` talk actions, the proposal chip in the panel after a job summary, the Skills tab on the Memory page with the version history and accept and reject, the `skills_auto_accept` setting in the Personal section, and portability export and import of the two tables beside the lessons.
Model: sonnet.

### Exit criterion

The Notepad job from Phase 1 run twice: after the first, a proposed skill named for it exists and is accepted by voice; the second run's prompt carries it, uses no screenshot, and finishes in fewer tool calls than the first.

## Phase 5 - The sandbox pass

The whole program, once, by hand, on a sandbox copy of the live database on a second port, as `docs/task-creation-plan.md` describes the recipe.
The three exit-criterion jobs from Phases 1, 2 and 4 are run by voice through the desktop app, the stop hotkey is pressed mid-job once, the confirmations are answered once by voice and once by button, and the Memory page is checked for the memories, the goal and the skill that should be there.
Anything that looks off on the way, related or not, is fixed in this pass, as `CLAUDE.md` asks.
Model: session.

## Later, not in this pass

- A macOS host and a Linux host on the same protocol.
- An `attempt` column on `tool_executions`, so a retried job's card shows only the current attempt.
- A stopword list for memory and skill matching.
- Mixed-DPI multi-monitor screenshots; screenshots are primary-display only today.
- A HUD chip for skill proposals.
- A per-user export of memories, goals and skills.
- Tool use on the API driver, so an instance with an API key runs the operator over the Messages API with the same registry instead of a Claude Code process.
- Streaming the operator's narration into the voice HUD as it works, sentence by sentence, the way the talk brain streams today.
- A per-application allowlist in the policy ("Friday may operate Chrome and VS Code without asking, and nothing else").
- A daily cost cap for jobs, read from `assistant_jobs.cost_usd`.
- Skills shared across an instance, and skills imported from a marketplace beside workflows.
- Proactive jobs from goals: a goal with a deadline and a `next_action` that Friday offers to run in the morning.
- Memory consolidation beyond dedup: merging episodes into facts, and relationships between memories, goals and projects.

## Open questions for the owner

1. Whether medium-risk calls run without asking by default (recommended yes, see Decisions).
2. Whether `system.exec` exists at all in the first pass (recommended yes, as `high`).
3. The stop hotkey: `CommandOrControl+Alt+Space` is proposed because it sits beside the talk hotkey and is unbound on Windows; say if another chord is wanted.
4. Whether the browser profile should be Friday's own (recommended, so nothing runs against the person's logged-in sessions unless they sign in there on purpose) or the person's Chrome profile.
5. Whether skills, memories and goals should join the portability bundle; they are per-user rows and nothing per-user is exported today.
6. Whether the browser should use the person's Chrome profile; a Friday-owned profile was assumed in the build.
