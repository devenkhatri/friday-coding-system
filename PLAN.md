# Friday AI Workplace - Development Plan

This plan turns the PoC into the product described in "Friday AI Workplace -.txt".
Each phase has an exit criterion; a phase is not done until its criterion holds.
Standing decisions made during PoC design are listed at the end, with the open questions that still need answers.

## Phase 0 - PoC (this repository, done)

Scope: one machine, one user, no auth.
Board -> workflow -> worktree -> staged Claude sessions -> MCQ park/resume -> commit -> PR (or local diff) -> reflection memory.

Exit criterion: a task travels Backlog -> Done with at least one human MCQ answered mid-run, and a lesson lands in memory.

## Phase 1 - Productize the core (single machine, real foundations)

Status: largely shipped in v0.2 (2026-08-27), earlier than planned and with more surface than planned.

Done in v0.2:
- TypeScript throughout; npm-workspaces monorepo: `packages/server` (Express 5 + tsx) and `packages/web` (React + Vite + Tailwind v4).
- SQLite via node:sqlite (zero native deps); PoC JSON state auto-migrated on first boot.
- Accounts: email/password (scrypt) + sessions, multi-user with owner/admin/member roles, per-project membership, invite links, Google OAuth config-gated.
- Dashboard landing with cross-project "Waiting on you" strip; per-project boards on real routes.
- Tickets: priority, assignee, labels, subtasks, comments, activity timeline; task detail tabs Overview / Technical / Activity; cost removed from cards.
- Per-project workflows with a visual builder + YAML toggle, import/export, validation endpoint.
- Marketplace: GitHub-registry format, browse/preview/import client, publishable registry scaffold in marketplace-registry/.
- Crash recovery: orphaned running runs are failed cleanly on boot; parked (waiting) runs survive restarts and resume by session id.
- LAN exposure as an explicit opt-in setting (localhost-only by default).

Still open in Phase 1:
- Run queue and budgets: per-system concurrency cap, per-run cost ceiling, rate-limit backoff surfaced on the board.
- Permission tightening: no bare Bash default, command allowlists, secret redaction in transcripts.
- Packaging: `npx friday` style start, tray/daemon mode, macOS/Linux verification (currently Windows-first).
- Due dates / duration fields from the vision doc.

Exit criterion: a real repo of yours uses Friday daily for small tasks, and a week of runs produces zero corrupted states, zero stuck runs that cannot be recovered from the UI.

## Phase 2 - Accounts, cloud control plane, multi-system

The web UI moves to the cloud; execution stays local.
The detailed plan for this phase, and for the packaging, security and billing work of Phase 4, is [`docs/productization-plan.md`](./docs/productization-plan.md).

- Account service: email/password + Google login.
- Device pairing: a system links to an account with a one-time code; the daemon keeps an outbound websocket to the relay (no inbound ports).
- The cloud holds: users, projects, boards, workflow definitions, run metadata, question queue.
- The daemon holds: repos, worktrees, transcripts, Claude auth; it executes commands signed by the control plane.
- Project sync: clone a project (repos + project memory) from one linked system to another from the UI.
- Sharing: invite a user to a project; access reconciliation checks that every member's GitHub identity can reach every repo (GitHub App installation, not shared bot accounts).
- Mobile-friendly board: answering MCQs from a phone is the killer moment; treat it as a first-class flow, including push notifications for "Waiting on You".

Exit criterion: two machines, two users, one shared project; a task started from a phone runs on a chosen system and its MCQ is answered from the phone.

## Phase 3 - The learning system (memory v2)

Turn reflection from an append-only log into something that provably improves runs.

- Provenance: every lesson records the run and task that wrote it.
- Confidence and decay: lessons start provisional; repeated confirmation promotes them, contradiction or staleness prunes them.
- Curation UI: memory diff review per run, one-click delete/edit, "why did the agent do X" traces back to the lesson that caused it.
- Injection budget: relevance-ranked selection instead of dumping whole files into prompts.
- Eval harness: replay a fixed task suite with and without memory; memory ships only if success rate and cost improve.
- Global-tier distillation stays per-user until the eval harness exists; cross-user learning is a separate, explicit, opt-in decision later.

Exit criterion: on the eval suite, memory-on beats memory-off on success rate at equal or lower cost, and no run in a month is traced to a poisoned lesson that curation could not remove.

## Phase 4 - Teams and scale

- Multi-tenant hardening, roles (admin/member/viewer), audit log.
- Billing: BYO Claude subscription per system stays the default; org API keys as the metered alternative.
- Fleet view: all systems, all running agents, queue depth, spend per project.
- Workflow template library; import/export; possibly community templates.
- Two-way Linear/Jira sync as an integration for teams that will not migrate boards.

Exit criterion: an external team (not yours) runs Friday for a month and renews by choice.

## Standing decisions (made during PoC design)

- Execution is local-first; the cloud is a relay and source of truth for coordination, never for code.
- Workflows are declarative YAML pipelines of gated stages; the autonomy dial lives per stage, gates default on.
- Agent auth is the machine's `claude login` (BYO subscription); API keys are a config option, not the default.
- GitHub access is per-user identity plus GitHub App installation; project-level bot accounts are rejected.
- A task targets exactly one repo until the single-repo loop is boringly reliable; cross-repo fan-out is a later feature.
- Memory is human-auditable markdown with human curation; no opaque vector stores for lessons.
- Friday never merges; humans (or an explicit merge-gate policy a human enables) merge.

## Open questions (need your answers, none block Phase 1)

1. Global memory semantics: per-user only, or eventually anonymized cross-user learning? (Phase 3 gate)
2. Who is user #1 after you: your team at Zimbs, or external design partners?
3. Board strategy long-term: own board only, or own board + Linear/Jira sync in Phase 4?
4. Business model: BYO subscription forever, or metered org plans on API keys?
5. Product name: "Friday" collides with existing AI products; rename before anything public?
