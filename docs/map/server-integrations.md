<!-- friday-map covers=packages/server/src/services/github.ts,packages/server/src/services/githubIdentity.ts,packages/server/src/services/gitIdentity.ts,packages/server/src/services/ghcli.ts,packages/server/src/services/gitops.ts,packages/server/src/services/pr-watch.ts,packages/server/src/services/evidence.ts,packages/server/src/services/evidenceCompare.ts,packages/server/src/services/generateEvidence.ts,packages/server/src/services/reverify.ts,packages/server/src/services/verification.ts,packages/server/src/services/verificationNotes.ts,packages/server/src/services/liveFrames.ts,packages/server/src/services/appUnderTest.ts,packages/server/src/services/androidDevice.ts,packages/server/src/services/desktopApp.ts,packages/server/src/services/attachments.ts,packages/server/src/services/portability.ts,packages/server/src/services/portability/,packages/server/src/services/docs.ts,packages/server/src/services/docs/,packages/server/src/services/docsBrand.ts,packages/server/src/services/docPlans.ts,packages/server/src/services/planBreakdownFromDoc.ts,packages/server/src/services/users.ts,packages/server/src/services/usage.ts,packages/server/src/services/tunnel.ts,packages/server/src/services/push.ts,packages/server/src/services/seed.ts,packages/server/src/services/demo.ts,packages/server/src/services/marketplace.ts,packages/server/src/services/mcp.ts,packages/server/src/services/toolShims.ts,packages/server/src/services/doctor.ts,packages/server/src/services/setup/,packages/server/src/doctor-cli.ts,packages/server/src/seed-cli.ts synced=2c211571088d16c1ce05eaf57ab1966a61194ac9 -->
# Server: integrations and platform services

Everything that connects Friday to the outside world (GitHub, a running product under test) or to the machine it runs on (the CLI login, tunnels, push, setup), plus project documents and import/export. No single lifecycle covers this file; each cluster below is its own.

## Files

**GitHub and git**
- `github.ts` - thin client for the GitHub OAuth App web flow and REST; one OAuth App per instance, one connection per user per project.
- `githubIdentity.ts` - READ (a person's own connection) versus WRITE (the project's pinned account, chosen from `gh auth login` accounts) - kept apart so nobody reaches a repo through a teammate's access; `readIdentity()` and `requireReadToken()` are also what `services/repos.ts`'s `syncForUser` uses to pull with the caller's own credentials.
- `gitIdentity.ts` - the global git commit name/email an agent stamps.
- `ghcli.ts` - reads the GitHub CLI's account list (`gh auth login` can hold several); never runs `gh auth switch`, never stores a token.
- `gitops.ts` - low-level git plumbing (clone, branch, commit, push, PR state); `redactArgs()` masks a smuggled-in token before it can reach an `Error` message. `currentBranch()`/`isDirty()`/`listBranches()`/`checkout()` back the sidebar's status row (`server-tasks-workflows.md`'s `services/repos.ts`) as well as a run's own worktree handling.
- `pr-watch.ts` - a 90s sweep: a task in review whose PR merged on GitHub is marked done and its worktree cleaned, without a person pressing Approve; `settleMerged()` (shared with `bulkMerge.ts`) also fires `codeMap.afterMerge()` (`server-ai-features.md`) so a merge Friday did not make itself still catches the base branch's code map up.

Cloning/pulling an included repo, checking a working copy out onto another branch, and the sidebar's own `repo-heads` endpoint live in `server-tasks-workflows.md`'s `services/repos.ts` and `routes/repos.ts` - `github.ts`/`githubIdentity.ts` here are read for the account/token only.

**Evidence and verification**
- `evidence.ts` - evidence sets: a stage's manifest + screenshots + recording become an attachment-backed record the ticket renders as a storyboard; sets are never overwritten, a rerun adds a new one.
- `evidenceCompare.ts` - pairs two evidence sets' steps by name and flags a still that changed by more than a sliver.
- `generateEvidence.ts` - "Generate evidence": `reverify.hasFlows()` decides between the two mechanisms behind one button - a branch with flows of its own under `e2e/friday/` goes through `reverify.request()` (no agent), one with none gets an agent that writes the first flow (`runner/evidenceRun.ts`); a run that ends with nothing to show still gets a comment (`onRunEvent`).
- `reverify.ts` - re-runs a branch's own recorded flows (`ownFlows()`, via `@friday/e2e/changed`'s `changedSpecs`/`resolveBaseRef` - the same selector `friday-e2e run --changed` uses, so the two can never disagree) against its current state; `hasFlows()` is exported for `generateEvidence.ts` to choose its path.
- `verification.ts` - how a project's product is started for a verification stage: web (port + health check), Android (emulator), desktop (debugging port), or "nothing to start" as a real, non-failing answer.
- `verificationNotes.ts` - the bridge from a project's verification memory notes (`verification.md`, written via `memory.appendBullet`) to a startable recipe; a missing setting is asked of a human in-run instead of blocking the stage.
- `liveFrames.ts` - the polled live view of a running flow (a frame per second/two, cleared per stage).
- `appUnderTest.ts` / `androidDevice.ts` / `desktopApp.ts` - starting the product under test for web, Android (via `adb`), and desktop (Chromium-based, remote debugging port) respectively; each isolates a fresh instance (a scratch port/data dir/emulator), never the real one.
- `attachments.ts` - file upload/download for tasks, evidence, and imports; the raw-body route that bypasses the global JSON body parser. `markSent`/`markSentIds` flip a task's staged files to sent (the latter for exactly the ids one stage-chat message named, `runner/sayFiles.ts`) so a composer or stage box stops offering them once they have gone out.

**Portability and documents**
- `portability.ts` / `portability/` - task/project import-export as a single self-describing JSON bundle: `bundle.ts` (format tags, shape coercion), `staging.ts` (upload-once token flow, 15-minute TTL), `attachments.ts`, `task.ts`/`taskExport.ts`/`taskImport.ts`, `project.ts`/`projectExport.ts`/`projectImport.ts`, `filename.ts`.
- `docs.ts` - project documents (references and plans): CRUD, `@doc:` slug resolution, staging into a run's `.friday/docs/`.
- `docs/core.ts` / `docs/refs.ts` - the split-out halves of `docs.ts` (document storage and `@doc:` reference resolution); `docs.ts` re-exports them.
- `docsBrand.ts` - the brand kit: brand documents (kind `brand`) each with a part, `brandKit()`, `stageBrandKit()` copying them into a run and `brandPromptSection()`; also the media size cap that applies only to brand documents (`docs/video-plan.md`).
- `docPlans.ts` - derives a plan document's badge state (`not_broken_down`/`breaking_down`/`converted`/`done`/`changed`) live from its columns, never stored.
- `planBreakdownFromDoc.ts` - "Break down into tasks" from a plan document: the same breakdown the whiteboard runs, without the conversation first.

**Machine and instance**
- `users.ts` - instance-admin role changes and removal for Settings > People; every check here is about what an admin still cannot do (touch their own role, leave zero owners).
- `usage.ts` - per-day recorded spend (`cost_usd` the runner/chat already accumulate), paired with `planLimits.ts`'s subscription-bucket fullness (see `server-ai-features.md`).
- `tunnel.ts` - a managed `cloudflared` quick tunnel child process for remote access; restarts with the server when enabled.
- `push.ts` - Web Push (VAPID keys generated once); always fire-and-forget, a notification failure can never touch a run.
- `seed.ts` - create-only seeding of master data (projects, repos, members, labels) for a database missing them; never overwrites a live row.
- `demo.ts` - creates the Demo project: a small guestbook web app as a real git repo plus two seed tasks.
- `marketplace.ts` - reads the community workflow registry (`marketplace-registry/`'s `index.json` and `workflows/*.yaml`); publishing is a pull request to that repo, Friday only ever reads.
- `mcp.ts` - which MCP servers a project may use and whether read-only or read-write; read-only is enforced by tool name once a cheap session has discovered them.
- `toolShims.ts` - writes the `friday-e2e` PATH shim so a stage can call it without Friday's own `node_modules/.bin` (which holds `tsc`/`vite`/`vitest`) leaking onto another repository's PATH.
- `doctor.ts` / `doctor-cli.ts` - the environment checks the boot banner and `npm run doctor` print (Node version, `claude`/`gh` presence and auth, MCP).
- `setup/` (`steps.ts`, `jobs.ts`, `index.ts`) - the Health page's catalogue of installable/sign-in steps and the in-memory one-job-at-a-time runner that drives them.
- `seed-cli.ts` - the CLI entry for `seed.ts`.

## How it fits

Called by `routes/github.ts`, `routes/portability.ts`, `routes/docs.ts`, `routes/system.ts`, `routes/setup.ts`, `routes/attachments.ts`, and from `services/runner/` (a verification stage starting the product, publishing a PR, evidence collection).
Owns `github_connections`, `evidence_sets`, `docs`, `imports` staging files, `push_subscriptions`, `settings` rows for tunnel/VAPID/marketplace.
Emits scoped `state` after writes; `pr-watch.ts` and `push.ts` are the two places a background sweep changes task state without a request in flight.

## Rules

- `gitops.ts` never lets a token reach an `Error` message or a URL - smuggle it via `-c http...extraheader=`, and redact before constructing any error.
- `portability.ts`'s ids never cross instances - repos/workflows re-map by name on import, never by numeric id; nothing secret (tokens, GitHub connections, run transcripts) travels in a bundle.
- `POST /imports` and the attachments upload route each scope their own raw body parser - the global 2 MB JSON parser must never sit in front of a file upload.
- `push.ts` calls must never throw into the caller's own transaction; a notification is best-effort, not a dependency of the write that triggered it.
