<!-- friday-map covers=packages/computer/,packages/server/src/services/computer/,packages/server/src/routes/computer.ts,packages/server/bin/friday-computer-mcp.mjs,packages/server/src/services/assistantJobs.ts,packages/server/src/services/assistantMemory.ts,packages/server/src/services/goals.ts synced=2c211571088d16c1ce05eaf57ab1966a61194ac9 -->
# Server: computer control

Friday operates the machine it runs on through a host process, a tool registry the operator calls through, a risk policy that decides each call, an audit row per call, and a stop that halts everything (docs/cognitive-architecture-plan.md).
A tool call's lifecycle: the policy decides it (allow, refuse, or ask a person), the audit opens a row, the tool runs against the host, and the audit closes the row.
The tools, the operator agent, goals, skills and assistant memories have landed.

## Files

- `packages/computer/src/protocol.ts` - the host protocol's types: `HostRequest`/`HostReply`/`HostReady`, the `HostOp` names, `Host`/`HostDisplay` (mirroring the server's), and the result shapes `Screenshot`, `UiTree`/`UiNode`, `WindowInfo`.
- `packages/computer/src/host.ts` - `HostProcess`: spawns a host hidden, numbers requests and matches replies by id, times each call out (`screen.shot` 5s, `ui.tree` 10s, else 15s), and restarts a dead host on the next call at most `restartLimit` (3) times a minute.
- `packages/computer/src/windows/script.ts` - `WINDOWS_HOST_SCRIPT`, a Windows PowerShell 5.1 loop over one C# class (`FridayHost`) compiled with `Add-Type`: screenshots, the UI Automation tree, `SendInput` mouse and keys, windows, apps, the clipboard, `release`.
- `packages/computer/src/windows/index.ts` - `spawnWindowsHost()`: writes the script to a hash-named `.ps1` and starts `powershell.exe -File` with it, hidden.
- `packages/computer/src/browser.ts` - `spawnBrowserHost()`/`browserHostSpawn()`: the browser as a second host on the same protocol, running `packages/e2e/src/browser-host.mjs` under this node with the profile and downloads folders in its env (`browser.open` 45s, `browser.download` 60s, else 20s).
- `packages/computer/src/index.ts` - `hostForPlatform()` (the Windows host on `win32`, else `UnsupportedHost`).
- `services/computer/host.ts` - the server's `Host` interface, `NullHost`, `currentHost()`/`setHost()`; every piece above it is testable with no machine.
- `services/computer/browser.ts` - `currentBrowser()`/`setBrowser()`: the browser host beside the desktop one, a `NullHost` until boot sets the real one; `canOperate()` stays the desktop host's call.
- `services/computer/tools/browser.ts` - the `browser.*` tools (open, read, text, find, click, type, press, scroll, back, tabs, tab, shot, download): by role and name, never coordinates, all through `currentBrowser()`; a click or typed submit on a destructive name is escalated by `describeTarget`.
- `services/computer/registry.ts` - `register()`/`get()`/`listings()`: each `ToolDef` has a dotted name, a zod input, a `risk`, and an optional target the policy reads.
- `services/computer/policy.ts` - `decide()`: refuses while stopped or when the job is not running, asks for `high`, asks for `medium` only when the person's policy says `ask`, and escalates a low call whose target matches `DESTRUCTIVE_TARGET`.
- `services/computer/audit.ts` - `begin()`/`end()` write one `tool_executions` row per call, with screenshots saved under the job's folder.
- `services/computer/stop.ts` - `halt()`/`clear()`/`halted()`: marks every running or waiting job stopped, kills its process tree, and asks the host to `release`; the per-boot stop token the desktop hotkey presents.
- `services/computer/jobs.ts` - the operator job lifecycle behind a `JobDriver` seam (`claudeDriver` is set at boot): start, confirm/deny, stop, finish on the `FRIDAY_JOB_RESULT` marker, one retry on the deep model when a first attempt reports `failed`, `jobByToken()`, and `recoverJobs()` at boot.
- `services/computer/jobsView.ts` - reading a job: `getJob()`, `jobPublic()`, `jobDetail()`, `listJobs()`.
- `services/computer/operatorPrompt.ts` - `operatorSystemPrompt()` (fixed text, the `FRIDAY_JOB_RESULT` contract) and `operatorPrompt()` (person, goal, registered sections, the prior-attempt block); `addPromptSection()` lets later steps add goals, skills and memories.
- `services/computer/driver.ts` - `claudeDriver`: a Claude Code session whose only tools are the `friday` MCP server (`mcpConfigFor()` writes its config, `SHIM_PATH` is the script); attempt 2 runs on the `assistant_operate_deep` agent.
- `services/computer/call.ts` - `toolListing()` and `callTool()`: one tool call end to end (lookup by MCP or registry name, validate, policy, confirm or refuse, audit, run, `tool_call`/`tool_result` events).
- `packages/server/bin/friday-computer-mcp.mjs` - the dependency-free MCP stdio shim; it relays `tools/list` and `tools/call` to `GET /api/computer/tools` and `POST /api/computer/call` with the job token.
- `services/computer/tools/` - the registered tools, `index.ts` registers them all: `screen.ts` (`screen.shot`, `ui.tree`, `ui.find`), `input.ts` (`mouse.*`, `keyboard.*`), `windows.ts` (`window.list`, `window.focus`, `app.open`), `clipboard.ts`, `fs.ts` (`fs.list/read/write/move/delete`), `system.ts` (`system.exec`), `skills.ts` (`skills.load`), `goals.ts` (`goals.update`).
- `services/computer/view.ts` / `target.ts` - the one screenshot-pixel space the model sees, and the control name a click or key would land on (what the policy reads).
- `services/computer/jobsConfirm.ts` / `jobsLearn.ts` / `jobsResult.ts` - matching a call to a confirmation already allowed; the memories and skills a job's prompt carries and the credit a skill earns; reading the `FRIDAY_JOB_RESULT` marker.
- `services/assistantJobs.ts` - the talk brain's side of the operator: `executeJobAction` (`operate`, `confirm_action`, `deny_action`, `stop_job`), `jobsSnapshot()` and `jobsQuery()`; action shapes live in `assistant.ts`.
- `services/assistantMemory.ts` - what the assistant remembers about a person (fact, preference, episode, relationship): `recall()` under a character budget, `remember()`/`forget()`, `form()` after a session or job (never throws), `decay()` (30 days unused loses 0.05, retired under 0.15, human-written never fades) and `startSweep()`.
- `services/goals.ts` - the assistant goals a person works toward over days (status active/paused/done, priority 1 to 4); added to the operator prompt through `addPromptSection()`.
- `services/computer/events.ts` - `emitJobEvent()`: the per-job JSONL transcript, mirrored as a user-scoped `job_event`.
- `routes/computer.ts` - `computerPublicRouter` (stop by stop token, and the shim's `/computer/tools` and `/computer/call` by job token, mounted before auth) and `computerRouter` (stop, resume, status, and the `/computer/jobs` routes).

## How it fits

`index.ts` mounts both routers, writes the stop token, and recovers jobs at boot.
The host processes live in their own package with no dependencies, so the desktop bundle inlines them like any other server dependency and nothing native is rebuilt per Electron version.
`HostProcess` is structurally a server `Host`, so a later step calls `setHost(hostForPlatform(...))`.
Owns `assistant_jobs`, `tool_executions` and `tool_confirmations`; emits `job_event` to the job's owner only.

## Rules

- Every coordinate in the host protocol is a physical pixel; the Windows host makes itself per-monitor DPI aware (falling back to `SetProcessDPIAware`) before measuring anything, and only the tool layer converts to and from screenshot space through `scale`.
- Every spawn is hidden (`windowsHide: true`, `-WindowStyle Hidden`); Friday never opens a console window.
- The Windows host starts with `-File`, never `-Command -`, so stdin stays free for the JSON lines, and its script stays ASCII with no backtick or braced variable (it lives in a `String.raw`).
- The policy refuses every call, and `startJob()` refuses to start, while the stop flag is set; a stop halts every job of every user and lasts until `POST /computer/resume` (or a restart) clears it.
- A timed-out host call does not kill the host; only an exit or `stop()` does.
