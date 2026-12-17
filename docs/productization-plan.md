# Friday productization plan

An assessment, as of 2026-09-05, of what keeps Friday on one machine, and an ordered plan to turn it into a product that shares data across systems and can be sold.
This document details what [`PLAN.md`](../PLAN.md) calls Phase 2 (cloud control plane, multi-system) and Phase 4 (teams and scale), and adds the packaging, security and business work a paying customer needs that neither phase names.
The map of the code it refers to is [`architecture.md`](./architecture.md).
The [agent providers plan](./agent-providers-plan.md) is its companion: that one is about which agent runs a stage and how it signs in, this one is about where it runs and who can see the result.

Each phase has an exit criterion.
A phase is not done until its criterion holds.
Each numbered step is meant to be one pull request that lands green on its own.

## How this was assessed

Three sources, read together.

- The code: `packages/server/src/env.ts`, `db/connection.ts`, `auth.ts`, `routes/auth.ts`, `sse.ts`, `services/runner/*`, `services/claude.ts`, `services/tunnel.ts`, `services/mcp.ts`, `services/appUnderTest.ts`, `routes/fs.ts`, `packages/desktop/src/main.ts`, `electron-builder.yml`, the install scripts and the release workflow.
- The vision document in the repository root and the roadmap in `PLAN.md`, in particular the Users, Systems and Projects model.
- The live instance's shape: one owner, a handful of projects, every run on this one machine.

## What keeps Friday on one machine

| Area | Today | Where |
|---|---|---|
| State | One SQLite file, and transcripts, chats, plans, worktrees, attachments, evidence recordings and all three memory tiers as folders beside it | `env.ts` |
| Runner | Spawns detached `claude` processes on the same host and tracks them in an in-memory map; a run row has a worktree path but no notion of a machine | `services/runner/live.ts`, `services/claude.ts` |
| Live events | A Node `EventEmitter`; a second server instance would never see them | `sse.ts` |
| Entities | Users, projects and memberships, but no organization above them and no system below them; a project is defined by a local folder path | `db/schema.ts` |
| Machine features in the API | The folder browser, MCP discovery from the machine's `~/.claude.json`, the app-under-test launcher and the Android emulator all assume the API server is the machine running agents | `routes/fs.ts`, `services/mcp.ts`, `services/appUnderTest.ts`, `services/androidDevice.ts` |
| Remote access | A Cloudflare quick tunnel with a new random URL on every start, or a LAN bind; the session cookie is `secure: false`; login throttling is a per-process map that resets on restart | `services/tunnel.ts`, `auth.ts`, `routes/auth.ts` |
| Secrets | GitHub OAuth tokens, the Anthropic key and both OAuth client secrets are plaintext in SQLite; the desktop updater token is plaintext JSON in the user-data folder | `github_connections.access_token`, `settings`, `desktop-prefs.json` |
| Distribution | The installers clone a private repository; the desktop self-updater needs each install to hold a fine-grained GitHub token to that repository | `install.sh`, `install.ps1`, `packages/desktop/src/main.ts` |
| Agent runtime | Runs need Claude Code installed and signed in on the machine, on a personal subscription | `services/claude.ts` |
| Platforms | Windows-first; macOS and Linux are exercised only by CI, never by a real run | `PLAN.md`, Phase 1 open items |

### What already points the right way

- The schema was written to survive a move to Postgres: integer keys, ISO text timestamps, JSON as text.
  Migrations carry ids, and the row drift test catches a column that changed without its type.
- Routes only parse, validate and call services, payload types live in one shared package, and every request goes through zod.
  The API is already a clean seam to put a network behind.
- Live events are delivered by project membership, so the authorization model for many users on one instance exists.
- Agent processes are detached and reattached by pid and file offset, so a run outlives the process that started it.
  A daemon that loses its connection can keep its run going.
- GitHub tokens are per user and per project, and a project chooses which account it pushes as.
- A project can be exported and imported as a bundle, and a workspace's shape can be seeded from a file.
- The web app is already a progressive web app with a manifest, a service worker and web push.
- Secrets are redacted from transcripts, and cost is recorded per run and per chat session.

## What a sellable Friday has to be

The vision document describes it: a user has an account, links several systems, creates or joins projects, clones a project onto any linked system, shares it with other users, starts a task on a chosen system, and answers its questions from anywhere.
Selling it adds what the vision does not say.
A stranger installs it without help, it updates itself from a channel they can reach, it keeps their secrets safe, it survives their machine going offline, and it bills them.

Exit criterion for the whole plan: two machines, two users, one shared project.
A task started from a phone runs on a chosen machine, and its question is answered from the phone.
The person who installed both machines never spoke to us.

## Target shape

Two deployable pieces from the same monorepo, and clients that talk only to the first.

### Control plane

Hosted by us, or self-hosted by a customer from the same image.
It owns accounts, organizations, systems, projects, boards, workflows, run metadata, questions and answers, canonical memory, events, the audit log and billing.
Postgres holds the rows; object storage holds attachments, evidence and whatever transcripts the customer chooses to keep there.

### Daemon

One per machine, as a new `packages/daemon`.
It holds the existing runner, the Claude driver, git operations, verification, MCP discovery and the folder browser, moved almost unchanged.
It pairs to an organization with a one-time code, keeps an outbound websocket to the control plane, executes commands such as "start run X here" and "answer question Y", streams events up and uploads evidence.
No inbound ports, no tunnel.
It keeps a small local SQLite for its outbox and its live process handles, so a disconnect loses nothing.

### Clients

The web app and the desktop app talk only to the control plane.
The Electron shell becomes a window plus a bundled daemon.
A headless daemon package installs as a Windows service, a systemd unit or a launchd agent, for build servers and CI boxes.

### Data model

Four additions.

- `organizations`: the tenant.
  Every user, project, system and setting belongs to one.
  The instance settings of today become organization settings.
- `systems`: a machine.
  Name, platform, pairing state, last seen, and a capabilities JSON recording the Claude Code version, whether `gh`, Playwright and the Android SDK are present.
- `runs.system_id`, and the same on chat and plan sessions: which machine is executing.
  Recovery at boot reattaches only runs that belong to the booting daemon.
- `project_systems`: which machines hold a clone of a project and at which path.
  The `dir` and `root_path` columns on `projects` move here.

The scheduler moves to the control plane.
It picks a system that is online, holds a clone and has a free slot, and a task can pin a system.
"Clone this project to my laptop" becomes the laptop's daemon cloning each repo under the requesting user's GitHub identity and pulling the project memory tier down.

### Daemon protocol

A versioned message set declared once in `packages/shared`, next to the SSE events.

- Down: `start_run`, `cancel_run`, `answer_question`, `message_run`, `start_chat`, `sync_repos`, `clone_project`, `list_dirs`, `discover_mcp`, `capabilities`.
- Up: `run_event`, `stage_result`, `question`, `evidence`, `heartbeat`, `capabilities`, `clone_progress`.

The daemon writes every upward message to its outbox first and deletes it on acknowledgement, so a reconnect replays what the control plane missed.
The control plane marks a system offline after missed heartbeats; its running runs stay `running` and keep going, because the process is on the daemon.

### Memory ownership

- The project tier becomes canonical in the control plane and is materialized into each worktree at stage start, so every system that clones the project sees the same lessons.
- The system tier stays on the machine, in the daemon's data folder.
- The global tier becomes per organization.
- Assistant lessons stay per user, as they are.

### Agent runtime

Which agent runs a stage, and whether it signs in with an account or an API key, is the subject of the [agent providers plan](./agent-providers-plan.md).
This plan adds one thing to it: in a fleet, that choice is made per system, because the CLI login and the key both live on the machine that runs the agent.

- Account mode, the machine's own CLI sign-in, stays the natural fit for an individual on their own machine.
  It needs a check against each vendor's commercial terms before it powers a paying customer.
- API-key mode is what lets an organization pay once and meter usage across its systems, so it becomes the default for teams.
  For Claude, the Agent SDK is the library form of the CLI and is one way to implement that route without a CLI install on the machine.

Anthropic's Managed Agents, where they host the sandbox, is a possible later tier for customers who do not want to run a machine at all.
It is out of scope for this plan.

### Where data rests

Run metadata, questions, plans, evidence stills and recordings live in the control plane.
Raw transcripts live on the daemon and stream through the control plane to whoever is watching, and are kept there only when the organization opts in.
A customer's code never rests in our cloud unless they choose it.

## Decisions already made

Carried from `PLAN.md`, and this plan keeps them.

- Execution is local-first; the cloud coordinates and never holds the code.
- Workflows are declarative YAML pipelines of gated stages.
- GitHub access is per-user identity plus a GitHub App installation; project-level bot accounts are rejected.
- Friday never merges; humans merge.
- Memory is human-auditable markdown.

## Decisions to make

Each has a recommendation; none blocks Phase A or B.

1. Hosted, self-hosted, or both.
   Recommendation: build the split so both work from one image, ship self-hosted first because it needs no cloud operations, then host.
2. Where transcripts rest.
   Recommendation: the default described above, with cloud retention as an organization-level opt-in.
3. Who pays the model vendor.
   Recommendation: both auth modes, chosen per system, with API-key mode the default for organizations of more than one person.
4. Open core or closed.
   Today the source and the binaries are one private repository.
   Distribution in Phase A separates them either way; this decision is about whether the source stays private.

## Phase A - Harden and package the single-server edition

The version that exists becomes sellable as a self-hosted team edition on one machine.
Everything here is needed by the multi-system version too, so nothing is thrown away.

1. Secrets at rest.
   A small `secrets.ts` in the server with envelope encryption under a master key read from the environment, or from the OS keychain inside the desktop app.
   A migration re-encrypts `github_connections.access_token` and the masked settings keys.
   The desktop updater token moves from `desktop-prefs.json` into Electron's `safeStorage`.
2. Sessions behind TLS.
   The session cookie is `secure` whenever the request arrived over HTTPS (the server already trusts the loopback proxy hop), `sameSite` becomes `strict`, and state-changing requests check `Origin`.
   The docs gain a reverse-proxy recipe with a real certificate; the quick tunnel stays as a convenience, not the remote-access story.
3. Login hardening.
   Login throttling moves from the in-memory map to a table so it survives restarts and applies across processes.
   Password reset and email verification arrive with an SMTP settings block; invites go out by email too.
4. Signed builds.
   Authenticode signing for Windows and Developer ID signing plus notarization for macOS in `release.yml`, with the certificates as Actions secrets.
   An unsigned installer is a SmartScreen warning and a Gatekeeper block, which no customer will click through.
5. A public release channel.
   Either a public releases-only repository or `electron-builder`'s generic provider over our own storage, so the updater needs no token.
   `install.sh` and `install.ps1` download the installer instead of cloning the source.
6. Service installers.
   `scripts/launch.mjs` grows a `--install-service` mode: a Windows service, a systemd unit, or a launchd agent, so the server runs on a shared box without a logged-in user.
7. A license.
   An organization-level license key, a signed token carrying seat count and expiry, validated offline at boot and shown in Settings.
   The check refuses new seats past the count and warns before expiry; it never stops a running run.
8. macOS and Linux for real.
   Run the suite and one real task end to end on each, and fix the platform branches around process killing and binary lookup.
   The plan's exit criteria all assume a mixed fleet.

Exit criterion: a stranger installs Friday on a shared machine from a download, puts it behind TLS, invites a teammate by email, and both run tasks for a week with no message to us.

## Phase B - The new entities, in place

Still one process.
The data model learns about organizations and systems before any code moves.

1. `organizations`.
   A migration creates one from the existing data, makes the instance owner its owner, and moves the instance settings under it.
   Every table that is per instance today gains `org_id`.
2. `systems`.
   The booting server registers itself as the first system of the organization, with its capabilities from the doctor checks.
   Settings gains a Systems page listing them.
3. `system_id` on runs, chat sessions and plan sessions.
   Recovery reattaches only runs whose `system_id` is this system.
4. `project_systems`.
   `dir` and `root_path` move off `projects`; a migration writes one row per project for the first system.
   Project settings shows where the project is cloned.
5. The scheduler picks a system.
   Online, holds a clone, has a free slot; a task may pin one.
   With one system the behavior is identical to today.
6. An audit log.
   One table, written from services for membership changes, settings changes, run starts and stops, answers and approvals.
   Settings gains a read-only view.

Exit criterion: every existing test passes, and the UI shows one system holding every project.

## Phase C - Extract the daemon

1. The protocol.
   The message set above, declared in `packages/shared`, with a version field and a compatibility rule: a control plane accepts the previous protocol version for one release.
2. `packages/daemon`.
   `services/runner/*`, `claude.ts`, `gitops.ts`, `appUnderTest.ts`, `androidDevice.ts`, `mcp.ts`, the memory file IO and the folder browser move here.
   The daemon keeps its own small SQLite for the outbox and live handles.
   The rule in `eslint.config.js` grows a clause: the daemon never imports from the control plane, and the control plane never imports from the daemon; both import only `packages/shared`.
3. A systems service in the control plane.
   It owns the websocket connections, routes commands, acknowledges events, and re-emits daemon events onto the SSE bus.
   Every route that called the runner directly calls it instead.
4. Pairing.
   Settings issues a one-time code; the daemon exchanges it for a system token, stored in the OS keychain or `safeStorage`.
   A revoked system loses its token on its next heartbeat.
5. The sandwich test.
   Control plane and daemon run as two processes on one machine.
   Route tests run against an in-process fake transport; the e2e helper drives the pair.
   Nothing ships until the existing suites pass through the seam.
6. Two machines.
   Clone a project to a second system from the UI, run a task there, answer its question from the first.
7. The desktop app and the service installer.
   The Electron shell bundles the daemon and a configured control plane URL; the service installer from Phase A installs the daemon.
8. Provider auth per system.
   The per-provider auth setting from the agent providers plan moves from the instance to the system, held by the daemon and never sent to the control plane.
   The marker protocol, cancellation and reattach behave the same in both modes.

Exit criterion: the plan's exit criterion, minus the phone.

## Phase D - Control plane storage and deployment

1. Postgres.
   The query helpers in `db/helpers.ts` become async and grow a Postgres driver; services follow, mechanically, with the typechecker driving the change.
   This is the largest single change in the plan, because `node:sqlite` is synchronous and every service is written that way.
   The daemon keeps SQLite, so nothing about a run changes.
   Self-hosted installs ship a compose file with Postgres in it; one database engine for the control plane everywhere, rather than two to test.
2. Object storage.
   Attachments, evidence and opted-in transcripts move behind a storage interface with a local-disk and an S3-compatible implementation, served through signed URLs.
3. Pub/sub for events.
   The `EventEmitter` in `sse.ts` becomes a thin layer over Postgres `LISTEN/NOTIFY`, so several control-plane instances can serve one organization.
4. Operations.
   A container image, TLS termination, continuous backups with point-in-time recovery, a restore drill in CI, structured logs shipped somewhere searchable, and error reporting.

Exit criterion: two control-plane instances behind a load balancer serve two organizations, a restore from last night's backup passes, and a daemon reconnecting after an hour offline replays every event.

## Phase E - Multi-tenant SaaS

1. The organization boundary everywhere.
   Every query carries `org_id`; the SSE `canSee` check does too.
   A tenancy test creates two organizations and asserts no read or event crosses between them.
2. A GitHub App.
   Installations per organization replace the per-instance OAuth App; each user's identity still comes through their own login.
   Access reconciliation reports which members cannot reach which repos.
3. Billing.
   Plans by seats and systems, metered Anthropic usage when a system runs on our key, enforced at run start and shown on the Usage page.
4. Telemetry and crash reporting.
   Opt-in, for the desktop app and the daemon, plus a status page.
5. Legal and data.
   Terms, privacy policy, a data processing agreement, export of a whole organization built on the portability service, and organization deletion with a grace period.
6. Onboarding.
   A hosted first run: create the organization, pair the first system, connect GitHub, create a project, and the demo project after that.

Exit criterion: an external team signs up, pairs a machine, and runs a task with no help from us.

## Phase F - Mobile as a first-class client

1. The board and task detail on a phone, with question cards first.
2. Push for a waiting question, a finished run and a failed run, each deep-linking to the ticket.
3. The assistant on mobile, voice included, as the existing web engine allows.

Exit criterion: the phone half of the plan's exit criterion.

## Cross-cutting rules

- A daemon never needs the control plane to keep a run going.
  It needs it to start one, to deliver a question and to receive an answer.
- Nothing about a run's worktree, branch, commit or PR changes in this plan.
  The runner moves; it is not rewritten.
- A security review of the control plane precedes the first hosted customer.
- Every phase keeps `npm run typecheck`, `npm run lint`, `npm run format:check` and `npm test` green at every step, as the repository rules require.

## What this plan does not do

- Cross-repo tasks, Linear or Jira sync, and the memory evaluation harness stay in `PLAN.md` Phases 3 and 4.
- iOS verification needs a macOS worker.
  This plan makes a macOS system an ordinary worker, which is the prerequisite; the iOS flow helper is separate work.
- Managed Agents as an execution tier is noted above and not planned.
