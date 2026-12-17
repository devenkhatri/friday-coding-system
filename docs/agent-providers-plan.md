# Agent providers plan: Gemini, Codex, Grok Build, and everything else

Friday runs every agent through one driver, `packages/server/src/services/claude.ts`, which drives the Claude Code CLI.
This plan adds the other coding agents as peers: Gemini CLI, OpenAI Codex (ChatGPT), xAI Grok Build, and OpenCode as the door to every other model, including local ones.
Each provider works two ways, through the CLI's own account sign-in or through an API key, and the person picks which per provider.
It was written on 2026-09-05 against `main` at 98ff238.
It ships as stacked pull requests, foundation first, each green on its own, and each phase has an exit criterion.

## Where the code stands today

### One seam, twenty-two callers

`services/claude.ts` (598 lines) is the only place Friday talks to a model.
`runClaude(opts)` spawns `claude -p --output-format stream-json`, detached, with stdout appended to an NDJSON file, and returns a handle with `promise`, `cancel`, `send`, `interrupt`, `endInput`, and `extendTimeout`.
Because output goes to a file rather than a pipe, a run survives a server restart: `runner/recovery.ts` reattaches with `attach: { pid, offset }` and the watcher resumes from the byte it left at.

Twenty-two modules import it, in four roles:

| Role | Modules | What they pass |
|---|---|---|
| Stage workers and judges | `runner/stage.ts`, `runner/checks.ts`, `runner/finalize.ts` | model, effort, permission mode, tool list, MCP config, the worktree-guard settings file, max turns, timeout, `interactive: true` for workers, `resume` across attempts |
| Conversations | `chat.ts`, `planMode.ts`, `assistant.ts` (with `warmClaude.ts`) | model, effort, permission mode, `interactive: true`, `resume` on a stored session id |
| Housekeeping brains | `improve.ts`, `discussion.ts`, `fold.ts`, `habits.ts`, `learning.ts`, `memory.ts`, `repoContext.ts`, `workflowDraft.ts`, `bulkMerge.ts`, `mcp.ts` (tool discovery) | a hard-coded `'sonnet'` or `'haiku'` on `main`, becoming `runAs(key)` from the in-flight built-in agents work; read-only tools, small turn budgets |
| Process plumbing | `androidDevice.ts`, `appUnderTest.ts`, `runner/lifecycle.ts`, `doctor.ts`, `warmClaude.ts` | only `killTree`, `pidAlive`, `resolveClaudeBin`, `claudeVersion` |

### What is Claude-specific

- The command line: `--model`, `--effort`, `--permission-mode`, `--tools`, `--allowedTools`, `--mcp-config`, `--strict-mcp-config`, `--settings`, `--max-turns`, `--resume`, and the stream-json stdin protocol behind `send` and `interrupt`.
- The stream shape: `system/init`, `assistant`, `user`, and `result` lines, `total_cost_usd`, `terminal_reason`.
- The vocabulary a workflow is written in: permission modes `default | acceptEdits | plan | bypassPermissions` and tool names `Read, Glob, Grep, Edit, Write, Bash, WebFetch, WebSearch` with `Bash(git *)` specifiers.
- The worktree guard (`worktreeGuard.ts`): a `PreToolUse` hook installed through a settings file.
- MCP: the machine's `~/.claude.json`, per-project config files, and the `mcp__server__tool` naming that `isReadTool` filters on.
- Cost: the CLI reports USD on every turn, and `cost_usd` columns on `runs`, `chat_sessions`, `plan_sessions`, and `assistant_sessions` accumulate it.
- Plan limits (`planLimits.ts`): the OAuth token in `~/.claude/.credentials.json` and Anthropic's usage endpoint.
- The model registry (`models.ts`): bare aliases and `claude-*` ids, synced from Anthropic's Models API with the `anthropic_api_key` setting, which agents themselves never see.
- Warm sessions for the voice assistant (`warmClaude.ts`): a long-lived `claude -p --input-format stream-json` process per key.
- The voice assistant's API fast path: when `anthropic_api_key` is set, `assistant.ts` calls Anthropic's Messages API directly for the same two built-in agents that drive its warm process, warm turns, and cold fallback, `assistant_talk` and `assistant_query`, each read through `runAs()`.
  It is the one place Friday asks a vendor API for an answer rather than a CLI, and it only takes a full Claude model id.
- The doctor's `claude` check and `launchLogin('claude')`.
- Session ids: `claude_session_id` on `chat_sessions`, `plan_sessions`, and `assistant_sessions`, and `session_id` inside a run's stage array.
- Copy in the web that says Claude where it means "the agent": `Chat.tsx`, `SystemSettings.tsx`, `ProjectSettings.tsx` (the MCP section), `Memory.tsx`, `ProjectShell.tsx`.
- `workflow-schema.ts` still exports `MODELS = ['sonnet', 'haiku', 'opus']`, which nothing imports.

### What is already provider-neutral

- The marker protocol.
  `FRIDAY_QUESTION` and `FRIDAY_STAGE_RESULT` are plain text on the last line of a reply; any model that follows instructions can emit them, and `parseMarker` in `util.ts` reads them off the result text, not off anything Claude-shaped.
- The transcript vocabulary.
  The runner, chat, the whiteboard, and drafts all emit `init | text | tool | tool_error | user_replay | result | interrupted | raw`, and the web renders exactly those (`task/Transcript.tsx`, `Chat.tsx`, `PlanMode.tsx`, `board/rows.tsx`).
- Everything around the agent: worktrees, branches, commits, PRs, evidence, checks, questions, interventions, memory, docs, and the live event bus.
- The escalation ladder and the judge already treat "which model" as data on the stage, so cross-vendor judging (one vendor implements, another judges) needs no new concept.

### Work in flight on this checkout

On 2026-09-05 the working tree carries uncommitted work from the dashboard and settings plan: `services/builtinAgents.ts` with `runAs(key)`, a `BuiltinAgent` type in `@friday/shared`, and a Settings page for them under `pages/settings/`.
It replaces the hard-coded `'sonnet'` and `'haiku'` in the housekeeping services with fourteen named built-in agents (task drafting, discussion, fold, memory, repo digest, merge all, MCP discovery, post-mortem, the assistant, and so on), each with a default model and effort an admin can override.
This plan builds on it rather than beside it: a built-in agent's choice becomes a qualified model like every other model field, and its Settings page uses the shared picker from phase 2.

## The providers, as they stand in September 2026

Verified against each vendor's documentation on 2026-09-05; the sources are listed at the end.
Items marked "verify" are checked in the first hour of that provider's phase, by running the real CLI on this machine and keeping its output as test fixtures.

| | Claude Code | Gemini CLI | Codex CLI (ChatGPT) | Grok Build (xAI) | OpenCode |
|---|---|---|---|---|---|
| Binary | `claude` | `gemini` | `codex` | `grok` | `opencode` |
| Headless | `-p` | `-p` | `codex exec "<prompt>"` | `-p` / `--single` | `opencode run "<msg>"` |
| Stream | `--output-format stream-json` | `--output-format stream-json` | `--json` (JSONL on stdout, progress on stderr) | `--output-format streaming-json` | `--format json` |
| Model | `--model` | `-m` | `-m` | `-m` | `-m provider/model` |
| Resume | `--resume <id>` | `--resume <id>` (id from the `init` event) | `codex exec resume <thread_id>` (id from `thread.started`) | `-r <id>` / `-s <id>` | `-s <id>` |
| Autonomy | `--permission-mode` | `--approval-mode default\|auto_edit\|plan\|yolo` | `--sandbox read-only\|workspace-write\|danger-full-access`, `-a never` | `--always-approve` (verify finer modes) | `--auto`, `permission` config |
| Tool narrowing | `--tools`, `--allowedTools` | `tools.core`, `--allowed-tools` | none (sandbox level only) | verify | per-agent `tools` map |
| Effort | `--effort` | none | `-c model_reasoning_effort=...` | verify | per-model `reasoningEffort` |
| Worktree guard | `PreToolUse` hook | `BeforeTool` hook (exit 2 blocks) | OS sandbox, writable root = cwd | hooks (verify names) | plugin `tool.execute.before` (verify) |
| MCP | `--mcp-config` | `mcpServers` and `mcp.allowed` in settings | `[mcp_servers.*]` or `-c` overrides | config.toml (verify per-project) | `mcp` in config |
| Account sign-in | `claude auth login` | Google sign-in on first run | `codex login` (ChatGPT) | browser sign-in on first launch (SuperGrok or X Premium+) | `opencode auth login`, per provider |
| API key | `ANTHROPIC_API_KEY` | `GEMINI_API_KEY` (or the Vertex variables) | `CODEX_API_KEY` | `XAI_API_KEY` | per-provider variable or `auth.json` |
| Cost reported | USD | tokens per model | tokens | verify | tokens and USD |
| Steer mid-turn | stdin stream-json | no (ACP later) | no (`codex app-server` later) | no (ACP later) | server API later |
| Survives a Friday restart | yes (file plus pid) | yes, same technique | yes, same technique | yes, same technique | yes, same technique |

### Gemini CLI

Stream events are `init` (session id, model), `message` (role and content chunks), `tool_use`, `tool_result`, `error`, and `result` (aggregated stats with per-model token usage).
The approval modes map one to one onto Friday's permission modes.
Hooks live in a settings file at `<cwd>/.gemini/settings.json`, which Friday can write into the worktree and keep out of git through the repository's shared `.git/info/exclude` (checked on 2026-09-05: git reads that file for every linked worktree, and does not read a per-worktree `info/exclude`).
The same file carries `mcpServers`, `mcp.allowed`, and `tools.core`.
Tool names differ from Claude's (`read_file`, `write_file`, `replace`, `run_shell_command`, `glob`, `search_file_content`, `web_fetch`, `google_web_search`); verify the exact names.
There is no turn-limit flag; verify, and see phase 3 for the fallback.

### Codex CLI

`--json` emits `thread.started { thread_id }`, `turn.started`, `item.started | item.completed | item.failed` with item types (`agent_message`, `reasoning`, `command_execution`, `file_change`, `mcp_tool_call`, `web_search`, plan updates), `turn.completed { usage }` with input, cached, output, and reasoning token counts, `turn.failed`, and `error`.
Nobody can answer an approval in `exec`, so the sandbox is the control: read-only for `default` and `plan`, `workspace-write` for `acceptEdits`, and `danger-full-access` only for `bypassPermissions`.
The sandbox is enforced by the operating system, which makes it a stronger worktree fence than a hook; verify what the Windows sandbox does on this machine.
Hooks are not documented for `exec`; treat them as absent.
`-C <dir>` sets the working directory, `--ignore-user-config` keeps the machine's own config and MCP servers out of a run, and `-c mcp_servers.<name>.command=...` adds the project's servers back in.
`--output-schema` could validate a final message structurally; it is noted, not used, because a stage reply carries prose and a marker together.
Account sign-in writes `~/.codex/auth.json`; `CODEX_API_KEY` is the documented key route for `exec`.

### Grok Build

xAI's terminal agent, open-sourced on 2026-07-15, stable 1.0 on 2026-08-07.
Headless flags are `-p` / `--single`, `-m`, `-s` / `--session-id`, `-r` / `--resume`, `-c` / `--continue`, `--cwd`, `--output-format plain|json|streaming-json`, `--always-approve`, and `--no-auto-update`.
Sessions are stored under `~/.grok/sessions`, config under `~/.grok/config.toml`, and `grok inspect` lists the hooks and MCP servers in effect.
The streaming-json shape looks ACP-derived (`session/update` carrying `agent_message_chunk`); verify the exact event set, whether an unapproved tool blocks or is denied when nobody is on the terminal, the hook event names and their stdin shape, and the per-project settings location.
Its config lets a model entry name a `base_url` and `env_key`, so Grok Build can also front any OpenAI-compatible endpoint; this plan does not use that, because OpenCode covers it more directly.

### OpenCode

Open source and provider-agnostic: 75+ providers including xAI, OpenAI, Google, Anthropic, OpenRouter, and Ollama for local models.
`opencode run` takes `--model provider/model`, `--session`, `--continue`, `--format json`, `--dir`, `--auto`, and `--agent`.
`opencode auth login` stores credentials per provider, and account-style logins are offered where a provider has one.
It also has a headless server (`opencode serve`) with an HTTP API and an SSE event stream, which is the natural route for steering later.
Its messages carry token counts and a computed USD cost.

### Cursor CLI and GitHub Copilot CLI

Both are subscription aggregators that reach GPT, Gemini, and Grok models on one login and speak a stream-json headless mode.
They fit the same driver shape and can be added later as two more drivers; they are out of this plan's scope.

## Decisions

1. **Drivers behind one seam, not an in-house agent loop.**
   The CLIs already carry the tool loop, sandboxing, MCP, session storage, and both sign-in routes.
   Friday writes one driver per CLI (about 200 to 300 lines each) against a shared `AgentDriver` contract, and keeps owning what it owns today: the prompt, the protocol, the worktree, the transcript, the checks.
2. **Every driver keeps the detach-and-reattach model.**
   A run must survive a Friday restart, so every provider is spawned detached with stdout appended to an NDJSON file and read back through the same watcher `claude.ts` uses today.
   Live steering over a pipe (ACP, `codex app-server`, OpenCode's server) is a later addition for conversations, never the way a stage runs.
3. **A model is `provider/model`, and a bare name means Claude.**
   Examples: `claude/sonnet`, `gemini/gemini-2.5-pro`, `codex/gpt-5.5-codex`, `grok/grok-4`, `opencode/xai/grok-4-fast`.
   OpenCode's own ids contain a slash, so the split is on the first one.
   Every stored value today is bare and keeps meaning Claude, so no data migrates and every marketplace YAML keeps working.
   The same rule qualifies stored session ids, because a resume token only means something to the provider that issued it.
4. **Claude's vocabulary stays the workflow format.**
   Permission modes and tool names are what a workflow is written in and what the marketplace exchanges; each driver translates them.
   A driver declares what it cannot honour so the UI can say so.
   Nothing degrades silently.
5. **Both auth routes, per provider, chosen by the person.**
   Each provider has an auth mode setting, `account` or `api_key`.
   In `account` mode Friday launches the CLI's own sign-in from Settings and strips that provider's key variables from the child's environment, so the machine's login is what runs.
   In `api_key` mode Friday holds the key (masked, instance-level, like `anthropic_api_key` today) and passes it to that provider's child and nowhere else.
   The doctor checks whichever mode is chosen.
   Claude gets the same choice: today its key only syncs the model list and agents always ride the login; after this plan the key can also run agents when the mode says so.
6. **Capabilities are data.**
   A driver declares `steer`, `resume`, `effort`, `toolNarrowing`, `guard: 'hook' | 'sandbox' | 'none'`, `mcp`, and `costUsd`.
   The runner, chat, and the web read them: a message to a stage on a non-steerable provider waits for the stage boundary and the composer says so; an effort control is hidden where effort means nothing; the workflow editor warns when a stage picks a provider that is not enabled.
7. **OpenCode is the door for everything else.**
   DeepSeek, Mistral, Qwen, Kimi, Llama through Ollama, and anything on OpenRouter arrive as `opencode/<provider>/<model>` through one driver rather than one driver each.
8. **Built-in agents choose their provider like everything else.**
   The in-flight `builtinAgents.ts` already gives every housekeeping call a named agent with a chosen model; this plan lets that choice be `provider/model`, so an instance without Claude at all can still generate drafts, fold updates, and reflect into memory.
   The two assistant agents, `assistant_talk` and `assistant_query`, stay on Claude until phase 8b, because the same choice also reaches the Messages API fast path.
9. **Usage is recorded per turn, per provider.**
   A new `agent_usage` table written by the seam itself replaces the approximation the usage endpoint makes today, carries tokens as well as USD, and prices token-only providers from an editable price table, marked as estimates.
10. **The live instance is never restarted or rebuilt by this work.**
    Each phase is verified on a sandbox instance with a copy of the database, per the existing convention.

## The contract

`packages/server/src/services/agents/types.ts` declares it; every phase below refers to these names.

```ts
type ProviderId = 'claude' | 'gemini' | 'codex' | 'grok' | 'opencode';

// parseModelRef('sonnet') -> { provider: 'claude', model: 'sonnet' }
interface ModelRef { provider: ProviderId; model: string }

interface AgentCapabilities {
  steer: boolean;            // send() and interrupt() reach a running turn
  resume: boolean;           // a session id can be resumed
  effort: boolean;           // the effort rung means something to this provider
  toolNarrowing: boolean;    // allowedTools is enforced, not merely asked for
  guard: 'hook' | 'sandbox' | 'none';
  mcp: boolean;
  costUsd: boolean;          // the provider reports money, not only tokens
}

// Today's ClaudeOptions with `model` required and the two Claude-shaped fields generalised:
// `guard` names the worktree instead of a Claude settings file, and `mcp` is the project's
// server list instead of a Claude config file; each driver renders its own file from them.
interface AgentOptions {
  model: string;             // 'sonnet' or 'gemini/gemini-2.5-pro'
  cwd: string; outFile: string; prompt?: string;
  effort?: string; permissionMode?: PermissionMode; allowedTools?: string[];
  maxTurns?: number; timeoutMs?: number; resume?: string | null;
  interactive?: boolean; env?: Record<string, string>;
  mcp?: RunMcpSpec; guard?: { worktree: string; root: string };
  attach?: { pid: number | null; offset?: number }; onOffset?: (offset: number) => void;
  onEvent?: (e: AgentEvent) => void;
}

interface AgentUsage {
  costUsd: number | null; estimated: boolean;
  inputTokens?: number; outputTokens?: number; cachedTokens?: number; reasoningTokens?: number;
}

// Today's ClaudeResult plus usage; sessionId is already qualified ('gemini/<id>', bare for Claude).
interface AgentResult {
  ok: boolean; resultText?: string; sessionId?: string | null; usage: AgentUsage;
  error?: string | null; timedOut?: boolean; terminalReason?: string | null;
}

interface AgentHandle extends ClaudeHandle { provider: ProviderId; capabilities: AgentCapabilities }

interface AgentDriver {
  id: ProviderId; label: string; capabilities: AgentCapabilities;
  bin(): string; version(): string | null;
  auth: {
    account: { loginCommand: string; signedIn(): boolean };
    apiKey: { envVar: string; validate(key: string): Promise<void> };
  };
  run(opts: AgentOptions): AgentHandle;
  listModels(apiKey: string | null): Promise<ModelEntry[]>;
  mcpToolName(server: string, tool: string): string;
}
```

`runAgent(opts)` in `agents/run.ts` parses the model, finds the driver, refuses a disabled provider with a plain error, records usage when the promise settles, and returns the handle.
That is the only function the twenty-two callers use.

## Phase 1 - The seam, with no behaviour change

### 1a. Extract `services/agents/`

- `types.ts`: the contract above.
- `process.ts`: `killTree`, `pidAlive`, and `resolveBin(provider)`, which generalises today's `resolveClaudeBin` (an `FRIDAY_<PROVIDER>_BIN` override, then `where.exe` on Windows, then the bare name).
- `stream.ts`: the detached spawn, the append-only out file with an optional sibling stderr file, the drain loop, the deadline and `extendTimeout`, attach mode, cancel, and the result promise.
  This is everything in `runClaude` that is not about Claude's argv or line shape, parameterised by a `LineParser` a driver supplies.
- `claude.ts`: the argv builder, the stdin protocol for `send` and `interrupt`, and the line parser, moved from `services/claude.ts`.
- `registry.ts`: `drivers`, `driverFor(ref)`, `parseModelRef`, `qualifyModel`, `qualifySession`, `splitSession`.
- `run.ts`: `runAgent`.

### 1b. Keep the old path working

`services/claude.ts` becomes a barrel that re-exports `runClaude` (now `runAgent` with a Claude model), `killTree`, `pidAlive`, `resolveClaudeBin`, and `claudeVersion`, so every importer compiles unchanged.

### 1c. Move the callers

Move the twenty-two importers to `runAgent` and `agents/process.js`, one PR per role group from the table above.
Rename `ClaudeEvent` and `ClaudeResult` to `AgentEvent` and `AgentResult` at the same time, keeping type aliases for one phase.
`mcpService.forRun` returns a `RunMcpSpec` (the servers, the read-only flag, and the known tool lists) instead of a rendered Claude config file; the Claude driver renders the same file it does today.
`worktreeGuard.settingsFor` moves behind the Claude driver's handling of `guard`.

### 1d. Test scaffolding

`test/fake-claude.mjs` stays as it is, and `FRIDAY_FAKE_<PROVIDER>` becomes the pattern for the others.
`mockClaude()` in `test/fixtures.ts` becomes `mockAgent()`, mocking `services/agents/run.js`; the old name stays as an alias until the last test file moves.

### 1e. The contract suite

`agents/contract.test.ts` runs one scenario table against a driver's fake: success with a marker, failure with a terminal reason, timeout, cancel, attach after a restart (a null pid and a pre-written file), the resume id surfacing, tool and tool error events normalised, usage surfacing.
Phase 1 runs it against Claude only; every later phase adds its row.

### 1f. Tidy

Retire `MODELS` from `workflow-schema.ts`.

### Exit criterion

Typecheck, lint, format, and tests are green.
`services/claude.ts` is under twenty lines and nothing outside it imports `runClaude`.
On the sandbox instance a bugfix workflow runs end to end with no visible difference in the transcript.

## Phase 2 - Providers as configuration

### 2a. Settings

New keys: `provider_<id>_enabled` (Claude on by default, the others off), `provider_<id>_auth` (`account` or `api_key`), and `provider_<id>_api_key` (masked).
`anthropic_api_key` remains the name of Claude's key.
`SETTING_KEYS` and `MASKED_KEYS` in `routes/system.ts` grow accordingly; the route stays a dumb key list and the logic lives in a new `services/providers.ts`.

### 2b. A provider payload

`GET /api/providers` returns `ProviderStatus[]`: id, label, enabled, auth mode, installed (with version), signed in (account mode), key present (api_key mode), capabilities, an install hint per operating system, and the models the registry holds for it.
Declared once in `packages/shared/src/api.ts`.

### 2c. Sign-in and the doctor

`launchLogin(tool)` grows to every provider's account sign-in: `claude auth login`, `gemini` (its first run offers the Google sign-in), `codex login`, `grok`, and `opencode auth login`.
The doctor gets one check per enabled provider, `provider:<id>`, required when enabled; its detail names the version and the auth mode, and its hint says what to do.
The existing `claude` check becomes `provider:claude`, and the dashboard-settings plan's cached doctor picks these up unchanged.

### 2d. The model registry

`ModelEntry` gains `provider`.
`isValidModelId` accepts a `provider/` prefix, `getModels()` qualifies bare entries as Claude on read, and `saveModels` allows fifty entries per provider.
`syncFromAnthropic` becomes `syncProvider(id)`, calling the driver's `listModels`: Anthropic `GET /v1/models`, OpenAI `GET /v1/models` filtered to chat and codex ids, Google `GET /v1beta/models` filtered to models that support content generation, xAI `GET /v1/models`, and OpenCode's own `opencode models` output (verify).
A sync needs a key even in account mode, as it does for Claude today, and the UI says so.
`DEFAULT_MODELS` becomes a map with a short, sensible list per provider.

### 2e. Gating

`isKnownModel` also requires the provider to be enabled.
Chat and whiteboard creation reject a disabled provider with "enable Gemini in Settings, Providers first".

### 2f. Built-in agents

`BuiltinAgent.choice.model` accepts a qualified model, validated through `isKnownModel` so a disabled provider cannot be chosen; the stored `builtin_agents` setting needs no migration because a bare name keeps meaning Claude.
`runAs(key)` returns the qualified model and `runAgent` resolves the driver from it, so every housekeeping service moves providers with no change of its own.
The two assistant agents, `assistant_talk` and `assistant_query`, keep a Claude-only picker until phase 8b: their one choice serves the warm process, the warm turn, the cold fallback, and the Messages API fast path, and the last of those only speaks to Anthropic.
The capability matrix applies here too: an agent moved to a provider without effort ignores its effort choice, and the Settings page says so next to the field.

### 2g. One picker

`components/ModelPicker.tsx` is one grouped select: an option group per provider, disabled groups for providers that are not enabled, and the current value shown even when the registry does not know it.
It replaces the six hand-rolled selects in `Chat.tsx`, `PlanMode.tsx`, `WorkflowEditor.tsx` (stage, escalation, judge, reflection), and `SystemSettings.tsx`.
`useModels()` returns entries with their provider, and a new `useProviders()` reads the payload from 2b.

### 2h. Settings, Providers

One card per provider: an enabled switch, an auth mode choice (Account or API key), a Sign in button or a key field depending on the mode, installed and signed-in status from the doctor, and the provider's model list with Sync and Reset.
The current "Claude models" section and the `anthropic_api_key` field move into the Claude card.
It lands as a tab beside the in-flight Built-in agents tab under `pages/settings/`, and that tab's per-agent selects switch to the shared picker.

### 2i. Environment hygiene

In `stream.ts` the child environment starts from `process.env` minus every provider key variable (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `OPENAI_API_KEY`, `CODEX_API_KEY`, `XAI_API_KEY`), then adds back only the running provider's key when its mode is `api_key`.
This is what makes "account or key, per provider" true rather than accidental.

### Exit criterion

Enabling Gemini with a key shows its models grouped in every picker.
Choosing one for a chat fails with "no driver for gemini yet" from `registry.ts`, not with a crash.
The doctor lists `provider:gemini` red until the CLI is installed.
Claude's behaviour is unchanged in account mode, and a Claude stage in `api_key` mode runs on the key (verified on the sandbox by the transcript's init line and the usage page showing no plan-limit buckets).

## Phase 3 - Gemini CLI

### 3a. Entry spike

Install the CLI, sign in both ways, and run three prompts headlessly with `--output-format stream-json`: a marker success, a tool error, and a resumed session.
Keep the NDJSON under `packages/server/src/test/fixtures/gemini/`.
Confirm the tool names, the hook's stdin fields, that `--resume` works together with `-p`, and how `mcp.allowed` behaves.

### 3b. The driver

`agents/gemini.ts` builds `-p`, `--output-format stream-json`, `-m`, `--approval-mode` from the permission mode, `--allowed-tools` from the tool list, `--resume`, and `--include-directories` when a stage needs the project's other repositories.
It writes a per-run settings file at `<worktree>/.gemini/settings.json` carrying `tools.core` (the allowed tools translated), `mcpServers` with `mcp.allowed` (the project's servers), and a `BeforeTool` hook matching `write_file|replace|run_shell_command` that runs a Gemini variant of `worktree-guard.mjs`.
The file's path is added to the repository's `.git/info/exclude` so it never reaches a commit; if the repository already tracks that file the driver leaves it alone and reports `guard: 'none'` for the run with a note in the transcript.
The line parser maps `init` to init and the session id, assistant `message` chunks to text, `tool_use` to tool (with the name mapped back to Claude's, so the transcript's tool icons keep working), a `tool_result` carrying an error to tool_error, `result` to result with token usage, and `error` to raw.
Gemini has no turn flag, so the driver counts `tool_use` events, kills the process past the budget, and reports `terminalReason: 'max_turns'` so the runner's existing budget handling applies unchanged.
Effort is unsupported and the capability says so.

### 3c. Tests

`test/fake-gemini.mjs` speaks the captured shape under `FRIDAY_FAKE_GEMINI`; the contract suite gains its row; a guard test shows the hook refusing a write into a sibling worktree.

### 3d. Capability copy

`task/ActiveRunComposer.tsx` says "Delivered at the next stage boundary" when the running stage's provider cannot steer, and the chat header hides the effort control for a provider without effort.

### Exit criterion

On the sandbox, the bugfix workflow with its implement stage on `gemini/gemini-2.5-pro` and its judge on Claude ends in a pull request.
The transcript shows tools and text, a restart mid-stage reattaches, the guard blocks a write outside the worktree, and both auth modes work.

## Phase 4 - Codex CLI (ChatGPT)

### 4a. Entry spike

Sign in with `codex login` and with `CODEX_API_KEY`.
Capture `codex exec --json` fixtures for a success, a failing command, and a resume.
Find out what `--sandbox workspace-write` enforces on Windows on this machine, whether `-a never` is implied by `exec`, and whether `-o` still writes the last message when `--json` is on.

### 4b. The driver

`agents/codex.ts` builds `exec --json -m <model> -C <cwd> --skip-git-repo-check --ignore-user-config -a never --sandbox <from the permission mode> -c model_reasoning_effort=<from the effort rung, max mapped to xhigh> -c mcp_servers.<name>.command=...`.
Resume is `exec resume <thread_id> "<prompt>"` with the same flags.
Stderr goes to a sibling `.stderr` file so progress lines never mix with the JSONL.
The parser maps `thread.started` to init and the session id, each completed `agent_message` to text (the last one is the result text), `command_execution` to a Bash tool event plus tool_error on a non-zero exit, `file_change` to Edit or Write per path, `mcp_tool_call` to a tool event named through `mcpToolName`, `web_search` to WebSearch, `reasoning` to nothing, `turn.completed` to result with token usage, and `turn.failed` or `error` to a failed result.
The guard is `sandbox`; tool narrowing is off, so a read-only judge runs `--sandbox read-only`, which is the same intent enforced harder.
Max turns uses the same counting fallback as Gemini.

### 4c. Tests

Fake, fixtures, the contract row, and a test that a `default` stage cannot write.

### Exit criterion

The same as phase 3 on the newest codex model the sync lists.
A review stage judged by Codex over a Claude implement stage passes and fails correctly on two prepared branches.

## Phase 5 - Grok Build

### 5a. Entry spike

Install (`irm https://x.ai/cli/install.ps1 | iex` on this machine), sign in through the browser and with `XAI_API_KEY`, and capture `-p --output-format streaming-json` fixtures.
Find out what an unapproved tool does headlessly, the hook event names and their stdin shape, the per-project settings location, and where the session id appears in the stream.

### 5b. The driver

`agents/grok.ts` builds `-p <prompt> -m <model> --cwd <worktree> --output-format streaming-json --no-auto-update`, `-r <id>` to resume, and `--always-approve` for `acceptEdits` and `bypassPermissions`.
For `default` and `plan` it uses whichever of "deny unapproved" or a per-project permission setting the spike finds.
If neither exists, `default` runs with `--always-approve` and a tool allowlist enforced through hooks, and the capability matrix says `toolNarrowing: false`.
The guard is a hook if the spike confirms the event names, else `none` with a doctor warning.
The parser follows the spike's fixtures.

### 5c. Tests

Fake, fixtures, the contract row.

### Exit criterion

The same as phase 3 on the current Grok coding model the sync lists.

## Phase 6 - OpenCode, and with it every other model

### 6a. Entry spike

Run `opencode auth login` for xai and openai, capture `opencode run --format json` fixtures, confirm the `OPENCODE_CONFIG` environment variable for a per-run config file, the `opencode models` listing, the plugin hook names, and a local model through Ollama.

### 6b. The driver

`agents/opencode.ts` builds `run <prompt> -m <provider/model> --format json --dir <worktree> -s <id>` and a per-run config file with `permission` (edit and bash allowed or denied from the permission mode), a `tools` map from the allowed tools, `mcp` from the project's servers, a guard plugin, and `provider.<id>.models.<model>.options.reasoningEffort` from the effort rung.
In account mode OpenCode's own `auth.json` is what runs; in `api_key` mode Friday passes the variable named by the model's provider segment (`XAI_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, and so on).
The parser takes the session id from the first event, text parts to text, tool parts to tool, errors to tool_error, and the assistant message's `tokens` and `cost` to usage.

### 6c. The registry

OpenCode entries come from `opencode models` filtered to providers with credentials, so the picker does not list seventy-five providers nobody signed into.

### 6d. Tests

Fake, fixtures, the contract row, and a test for ids with two slashes such as `opencode/ollama/qwen3`.

### Exit criterion

A stage on `opencode/xai/grok-4-fast` and a chat on `opencode/ollama/<a local model>` both work on the sandbox, and the doctor shows which OpenCode providers are signed in.

## Phase 7 - Usage, cost, and limits per provider

### 7a. The table

Migration `0035-agent-usage` creates `agent_usage(id, provider, model, kind, ref_id, project_id, cost_usd, estimated, input_tokens, output_tokens, cached_tokens, reasoning_tokens, created_at)`, written by `runAgent` when a promise settles, with `kind` one of run, chat, plan, assistant, draft, housekeeping.
`db/rows.ts` is updated in the same PR.

### 7b. Prices

A `model_prices` setting (JSON: qualified model to USD per million input, output, and cached tokens) is editable under each provider's card and seeded with the vendor's published list prices at the time of the phase.
`estimated` is set when a cost came from the table.
The existing `cost_usd` columns keep accumulating, now fed from `usage.costUsd` whether real or estimated.

### 7c. The payload and the page

`GET /api/usage` returns per-provider buckets: `ClaudeUsage` becomes `AgentUsageSummary` with `providers: { id, today, total, estimated }[]`, and `plan_limits` becomes per provider with an `unavailable` reason.
Claude keeps the OAuth usage endpoint; Codex, Gemini, and Grok report that no limits API exists until one does.
The dashboard usage tile and the Settings usage section show a stacked per-provider bar.

### Exit criterion

After a mixed run (Claude implements, Codex judges) the usage page shows two providers with the right split, and the token-only provider is marked as estimated.

## Phase 8 - Parity and polish

### 8a. Steering for conversations

`agents/live/` adds an ACP client (Gemini CLI, Grok Build, and Claude Code through its ACP adapter speak it) and a `codex app-server` client.
Chat and the whiteboard use them where `live: true` already means "steerable now, gone after a restart".
Stages stay one-shot.

### 8b. The voice assistant

`warmClaude.ts` becomes `agents/warm.ts` with the Claude stdin implementation and the ACP one from 8a.
`assistant_model` can then name any provider with warm support, and the picker hides the others, since a cold turn is too slow to feel like a conversation.

### 8c. Repository context

`repoContext.ts` also inventories `AGENTS.md`, `GEMINI.md`, `.gemini/`, `.codex/`, `.grok/`, and `.opencode/`, since a repository that has adopted several agents carries rules for each.

### 8d. Copy

Every place listed above that says Claude where it means the agent says "the agent" or names the session's provider.
The MCP copy in project settings lists each enabled provider's add command.

### 8e. Marketplace and imports

A workflow naming a provider that is not enabled imports with a warning banner on the editor and cannot start a run until the provider is enabled; the message names the stage and the provider.

### 8f. Seeds and docs

Seed workflows keep Claude defaults.
The builder's judge hint suggests judging on a different vendor from the worker.
`docs/architecture.md` gains an "Agent providers" section replacing "The Claude CLI driver".

## Order and sizing

| Phase | PRs | Depends on | Who does the work |
|---|---|---|---|
| 1 Seam | 5: `agents/` plus the barrel, one per caller group, the contract suite | nothing | 1a on the session model; 1c fans out to sonnet, one PR per group |
| 2 Configuration | 4: settings and doctor; registry and built-in agents; ModelPicker; the Providers page | 1, and the in-flight built-in agents work merged | 2a and 2d on the session model; 2g and 2h on sonnet |
| 3 Gemini | 2: driver with fake; capability copy | 2 | spike and parser on the session model; fake and tests on sonnet |
| 4 Codex | 2 | 2 | same |
| 5 Grok Build | 2 | 2 | same |
| 6 OpenCode | 2 | 2 | same |
| 7 Usage | 2: table and seam write; payload and UI | 1, and at least one of 3 to 6 | session model for the migration; sonnet for the UI |
| 8 Parity | 5, independent of each other | 3 to 6 as relevant | 8a and 8b on the session model; 8c to 8f on sonnet |

Phases 3 to 6 are independent of each other once phase 2 is in, and can run in any order or on parallel branches.
Gemini goes first because its flags map most directly and its hook model matches the guard Friday already has.

## What this plan does not do

- It does not build an agent loop inside Friday or call any vendor's chat API directly for agent work; the only direct API calls are the model-list syncs and key validation.
- It does not add per-user or per-project keys; auth stays instance-level, as it is today.
- It does not change the workflow format; a workflow written before this plan runs unchanged, and one written after it is a superset (`provider/` prefixes on model fields).
- It does not make stages steerable on providers whose CLIs cannot take a message mid-turn; those messages wait for the stage boundary, which Friday already supports.
- It does not add automatic failover between providers on a rate limit; that is a natural follow-up once usage per provider exists.
- It does not bundle any CLI into the desktop app; each is installed on the machine and the doctor says how.

## Execution

- Every phase is one branch `friday/<NN>-<slug>` off `main`, merged through a pull request, with `main` merged in before the PR opens.
- Each driver phase opens with its spike, and the spike's captured output is committed as fixtures before the driver is written, so the parser is written against real lines rather than the documentation's description of them.
- Mechanical work (moving importers, fakes shaped from fixtures, pickers, copy) goes to sonnet agents, one per file or PR; the seam, the parsers, the migration, and the guard mechanisms stay on the session model with a human reading the diff.
- Verification runs on a sandbox instance with a copy of `data/`, never on the live instance on port 4520; no agent commits, stashes, restarts the live instance, or rebuilds the web bundle.
- Before every PR: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`.

## Sources

- Gemini CLI headless reference: https://geminicli.com/docs/cli/headless/
- Gemini CLI hooks: https://geminicli.com/docs/hooks/
- Gemini CLI configuration: https://geminicli.com/docs/reference/configuration/
- Codex non-interactive mode: https://developers.openai.com/codex/noninteractive/
- Grok Build announcement: https://x.ai/news/grok-build-cli
- Grok Build source: https://github.com/xai-org/grok-build
- Grok Build headless reference: https://docs.x.ai/build/cli/headless-scripting
- OpenCode CLI: https://opencode.ai/docs/cli/
- OpenCode server: https://opencode.ai/docs/server/
- OpenCode providers: https://opencode.ai/v2/docs/providers
- Cursor CLI headless mode: https://cursor.com/docs/cli/headless
- GitHub Copilot CLI programmatic reference: https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference
