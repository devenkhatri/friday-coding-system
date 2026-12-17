<!-- friday-map covers=packages/server/src/services/runner/,packages/server/src/services/runner.ts,packages/server/src/services/claude.ts,packages/server/src/services/claudeStreamEvents.ts,packages/server/src/services/warmClaude.ts,packages/server/src/services/worktreeGuard.ts,packages/server/src/services/liveSession.ts synced=2c211571088d16c1ce05eaf57ab1966a61194ac9 -->
# Server: the runner

The runner turns a task into a sequence of headless Claude Code sessions ("stages") in a dedicated git worktree, and turns their outcome into a pull request. Its lifecycle: a run starts (`lifecycle.ts`), drives one stage at a time through attempts, check rounds and gates (`stage.ts`, `checks.ts`), and ends in `finalize.ts` (commit, push, PR, summary) or `followups.ts` for a later small change - reattached after a restart by `recovery.ts` if it was mid-flight.

## Files

- `runner.ts` - a 61-line barrel documenting the module split and re-exporting the runner's public surface; submodules import each other directly, never the barrel.
- `state.ts` - the run row, its stage array, and queries over both; `StageState.proposed_task` (`ProposedFollowUp`, mirrored in `@friday/shared`'s `api.ts`) is the follow-up ticket a finished stage's result recommended, written by `proposedFollowUp.ts`.
- `live.ts` - the only module-level mutable state: `activeRuns` (a `Map<runId, { cancel, canceled }>`) and the GitHub account each run acts as.
- `events.ts` - the run transcript (one JSONL file per run) and the marker protocol (`FRIDAY_QUESTION`, `FRIDAY_STAGE_RESULT`), mirrored onto the SSE bus.
- `prompts.ts` - everything an agent is told: the app-verify tutorial, the sibling block, workspace blocks, the code-map block, memory/lesson context (`contextBlocks`), and the "decisions already made" block.
- `siblingBlock.ts` / `workspaceBlocks.ts` / `codeMapBlock.ts` - prompt sections split out of `prompts.ts` to stay under the file-size limit: another repository's info for a repo-scope stage, a project-scope stage's own working rules and prior reports, and the code-map index/area-file list.
- `workspace.ts` - the task workspace: one worktree per repository, opened lazily by the first project-scope stage of a task and reused after.
- `evidence.ts` / `evidenceRun.ts` - what a stage attaches to show its work.
- `questions.ts` / `answers.ts` - parking a run on a human (or the counter agent) and applying an answer; the counter agent's answers take the same branches with a null user.
- `autopilot.ts` - the counter agent that decides a gate, question, or exhausted check in a person's place on an Autopilot task, and the `decisions` rows it leaves.
- `interventions.ts` / `messages.ts` - amendments applied at a stage boundary, and steering a live stage mid-run; `sendToRun`'s `SendMessageOpts.sections`/`attachments` carry a stage box's staged prompt sections and `SaidAttachment[]` through to the framed message and the `human` event, without putting the sections themselves in the stored chat body.
- `checks.ts` - the check command and the independent judge round; `judgeProtocolBlock`, `Finding` (with its optional `repo`), baseline checks.
- `stage.ts` - one stage end to end: attempts, check rounds, product; `launchTarget()`, `reposFromMarker()`, `projectStageExtras()`; `finishStage()` also reads a finished stage's `proposed_task` off its FRIDAY_STAGE_RESULT via `proposedFollowUp.ts`, written on every done stage (null when it named none) so a rerun clears a stale recommendation.
- `proposedFollowUp.ts` - task #140: parses a finished stage result's `proposed_task: {title, description}` into a `ProposedFollowUp`, truncated to `MAX_PROPOSED_TITLE`/`MAX_PROPOSED_DESCRIPTION`; a proposal with no usable title reads as null, exactly like a result that never mentioned the field.
- `rungs.ts` / `planEffort.ts` - resolving a stage's `rung` to a model/effort, and parsing a plan's "Effort:" line back onto the task.
- `lifecycle.ts` - starting a run, driving it (`execute()`), and every way it ends; `blockEnd()`.
- `finalize.ts` / `finalizeSync.ts` - commit, push, PR, summary, reflection; the base-branch merge-and-check sync before finalize, then `codeMap.refreshForRun()` (`server-ai-features.md`) so the PR carries its own code-map update before `publishBranch` commits and pushes it.
- `followups.ts` / `recovery.ts` - small changes on finished work, and reattaching runs after a restart.
- `lead.ts` / `leadOrder.ts` / `leadRetarget` (`retarget.ts`) / `leadSpawn.ts` / `leadBoard.ts` - the lead-and-children model for a project-scope workflow: fanning a repository-scope block out to one child run per repository (`startRepoBlock`), wave ordering by `consumes` edges, the cross-repository retarget loop, subtask hand-off, and the board's lead-run payload shape.
- `stageChat.ts` / `stageControl.ts` - the per-stage chat (`sayToStage`, delivery states `now`/`boundary`/`held`/revise) and stop/skip/resume; all operations on one run serialize through a per-run lock. `sayToStage` takes the box's `attachmentIds` alongside the words and marks them sent (`attachments.markSentIds`) once delivered, held or queued.
- `sayFiles.ts` - what a stage box's message carries besides its words: `sayFiles()` checks a box's attachment ids against the run's own task (refusing another task's file or someone else's upload), `saidAttachments()` shrinks them to the chat's `SaidAttachment` shape, and `saySections()` stages the files and any `@doc:` references in the text into the run's worktree and renders the "Attached files"/"Referenced documents" prompt sections an agent reads after the words.
- `deltaCoalescer.ts` - coalesces `text_delta` events to one per 100ms for the live-typing effect.
- `appSlot.ts` / `baseline.ts` - allocating a port/slot for a stage that starts the product under test, and the baseline-check output comparison.
- `claude.ts` (top-level `services/`) - drives the Claude Code CLI headlessly (`claude -p`, stream-json), spawned **detached** so a session survives a server restart; `attach()` reattaches by pid and file offset; cancellation kills the whole process tree. `timeoutMs` is a deadline that `timeoutCapMs` can stretch: a session still producing output (within `activeWithinMs`) at the deadline is extended `extendStepMs` at a time up to the cap, and a quiet one still dies as "stage timed out"; `stage.ts` passes a cap of two budgets, and the handle's `extendTimeout()` lets a steering message buy time.
- `claudeStreamEvents.ts` - parses the `--include-partial-messages` stream shapes (`text_delta`, tool results) out of `claude.ts`.
- `warmClaude.ts` - one long-lived `claude -p --input-format stream-json` process per key for the voice assistant, paying CLI start-up once; falls back to a cold call on any failure.
- `worktreeGuard.ts` - enforces that a stage may write only inside the worktree(s) its prompt named.
- `liveSession.ts` - the in-memory registry of steerable live sessions (stage runs, chats, plan whiteboards); intentionally has no persistence, since a reattached process has no stdin pipe.

## How it fits

Called by `routes/runs.ts`, `routes/tasks.ts` (start/rerun/cancel), `services/scheduler.ts`, `services/bulkMerge.ts`, and `services/followUpConflicts.ts`.
Calls `services/claude.ts` to drive agents, `services/builtinAgents.ts` for the counter agent, `services/repoContext.ts`/`codeMap.ts` for prompt context, `services/evidence.ts`, `services/github.ts`/`gitops.ts` to publish, and `db/` for `runs`/`run_events`/`decisions` rows.
Owns `runs`, `run_events`, `run_interventions`, `decisions`; emits `run_event`, `chat_event`, `state` (scoped by `project_id`/`task_id`), `stage_stopped`/`stage_skipped`/`stage_revised`/`stage_held`.

## Rules

- Cancellation always kills the whole process tree (`claude.ts`'s `killTree`); never leave an orphaned child process.
- A project-scope stage may read another repository's worktree but must never write outside the worktree(s) its own prompt named - enforced by `worktreeGuard.ts`, not by convention.
- Never renumber or skip the check-round budget silently: a judge's `decision` field asks a person only for a real choice; every other finding goes back to the worker as its next brief (`checks.ts`).
- `recovery.ts`'s `recoverActiveRuns()` must reattach every `scope = 'repo'` run before any `scope = 'project'` one, so a lead re-entered at a repository block never drives an already-active child twice.
- Autopilot's counter agent (`autopilot.ts`) may never abort a run or accept work a check rejected, sends a stage back at most twice (`MAX_STEERS_PER_STAGE`) before its next steer becomes a park, and treats a missing marker or a verdict it may not use as `park` - the safety limits that keep it from making an irreversible call in a person's place.
- `finalize.sync` (default true) merges the base branch before finalize runs; a conflict or a failed check after that merge starts one `sync` worker stage to resolve it, and setting `finalize.sync: false` skips the merge entirely.
