# Friday task chat plan: one chat per stage

An ordered plan, agreed with Jwal on 2026-09-13, for the third shape of the task Chat tab.
It follows [`task-tabs-plan.md`](./task-tabs-plan.md), which kept the thread as the way to drive a task and brought the record back as tabs.
The thread still does not feel like talking to an agent.
A reply lands as a finished block, the agent's work is hidden in the Runs tab, and the box carries five modes and a label that changes with the run's state.
Between stages the box goes quiet, and a message to a finished stage has no home at all.

This plan makes the Chat tab feel like a raw Claude Code session: one chat per stage, text that streams as the agent types, every tool call visible as a row, and a box that does one thing.

## Decisions

Jwal decided these on 2026-09-13.

1. The chat is with the stage agent itself, not with a stand-in.
   No second voice answers between stages.
2. The Chat tab holds one sub-tab per workflow stage.
   A Feature run shows Plan, Implement, Verify and Sync.
3. The thread shows the agent's text as it streams and each tool call as a compact row that expands to its input and output.
   Thinking blocks stay hidden.
4. The box has no modes.
   What Send does depends only on which stage tab is open.
5. Typing into a finished stage resumes that stage's own session with the message.
   Whatever is running after it is stopped, and the later stages restart on the revised result.
6. Typing into a stage that has not started holds the message for that stage.
   It is shown in the tab with a marker and delivered as the agent's first user messages when the stage begins.
7. Above the chat, the selected stage has Stop, Skip and Rerun controls.
   Skip is allowed on every stage, Plan included; Implement then runs from the spec alone, as Quick does.
8. The read-only discussion agent, team notes, interrupt and replan leave the box.
   The Activity tab still records notes; the discussion agent keeps its service and tests but is no longer reachable from this tab.
9. A revise on a finished run replaces the quick-change follow-up.
   While the task is in review and the worktree exists, typing into a stage resumes it and reruns what follows, so Sync pushes again and the PR updates.
   The follow-up path survives only for an approved task whose worktree is gone.
10. Before the first run the Chat tab keeps the spec box and the Start button.
    The stage strip appears with the first run; the spec is the instruction until then.
11. Streamed text is coalesced on the server to one live event per hundred milliseconds.
    It reads as typing and keeps the event bus quiet for a project with several viewers.
12. A stopped stage counts on the dashboard's Waiting on You tile with its own wording, "Implement stopped on #102".
    The board column already places the task under Waiting on You by status.

## The page

The Chat tab keeps its place and its rail.
From top to bottom: the stage strip with the stage controls at its right, the stage chat, the box.
Task #141 joined the strip and the controls into one row, so the chat starts one band higher.

### The stage strip

The progress strip becomes a row of tabs, one per stage of the run's workflow, each with the stage title and a status dot.
The tabs read as connected steps: a short rule joins each pair and turns green once the step before it is done, and the open tab sits on the accent.
The dot reads pending, running, waiting, done, failed, stopped or skipped.
The tab of the stage that is running or waiting is selected when the tab opens; a finished run opens on its last stage.
A task with more than one run gets a run picker at the left of the strip, showing the active or latest run by default.
A task with no run yet shows no strip and keeps today's spec box and the Start button.
On a phone the strip scrolls sideways.

### The stage controls

At the right end of the strip's row, for the selected stage only.

- **Stop** while the stage runs.
  It kills that stage's process, marks the stage stopped and parks the run as waiting.
  The run is not canceled and the task is not held.
  The box stays live: typing resumes the session, and a Resume button continues it without a message.
- **Skip** while the stage is pending, running or stopped.
  A pending stage is marked skipped and the run passes over it.
  A running stage is stopped first.
- **Rerun** once the stage is done, failed, stopped or skipped and nothing in the run is running.
  It is the existing rerun-from-stage operation, reached without leaving the chat.

### The stage chat

The chat renders that stage's slice of the run's event stream, oldest first, tail-following as today.

- Your messages: what you typed into this stage, including messages held for a stage that has not started.
  A held message shows a "delivered when this stage starts" marker and a Withdraw link until it is delivered.
- The agent's text: one bubble per assistant turn, filled in as deltas arrive and settled when the full text event lands.
- Tool rows: one row per tool call, showing the tool name and its one-line detail, expanding to the call's input and the result's output.
  Contiguous tool calls collapse into one group row with a count, the way the Runs tab transcript does today.
- Stage lines: started, done, failed, stopped, skipped, revised, "continued from Plan" when the stage carried on the previous stage's session, "attempt 2" when a stage was retried, and a check round's start and verdict.
  Each is a left-aligned marker with a dot in its tone, its time, and a hairline running on to the right, so it reads as part of the conversation.
- The judge's lines in Verify, labelled as the judge.
  A message typed into Verify always goes to the implementer.
- The plan gate card at the bottom of the Plan tab, unchanged: read, edit, approve.
  Typing into the Plan tab while the gate is open resumes the plan agent with the message, supersedes the open gate, and opens a new one on the new version.
- The review card at the bottom of the last stage, unchanged.

### The box

One text area and one Send button, labelled by the open stage: "Send to Plan", "Send to Implement".
A short helper line under it says what will happen, one of four:

- "Delivered now" when the stage's agent is live.
- "Held until the next stage boundary" when the stage is running but not reachable, which happens to a stage reattached after a server restart.
- "Resumes this stage and restarts Verify and Sync" for a finished, stopped or gated stage.
- "Held until Verify starts" for a stage that has not begun.

Enter sends, Shift+Enter breaks a line, and the box takes the focus when the tab opens on a stage that can take a message.

The box is the pre-run composer's `PromptBox` (task #141), so a file can be attached, pasted or dropped, and a document referenced with `@`.
Files are uploaded against the task at once and shown in the box until they go out.
Send names them in `StageSayRequest.attachment_ids`; the server checks they are the task's own, stages them into the worktree's `.friday/attachments`, and puts the "Attached files" and "Referenced documents" sections after the words the agent reads, live or as a resumed turn.
A held message needs no sections, because the brief of the stage it waits for names every file the task has.
The chat shows the files as links under the words they went out with.

A task that is done shows no box at all: there is nothing left to send.

### Deep links

`?at=plan` opens the Plan tab and scrolls to the gate card.
`?at=composer` opens the stage that is running or waiting and focuses the box.
`?at=review` opens the last stage and scrolls to the review card.

## Contract

The shared types are written first so the server and the web can be built at the same time.

### Events

`RunEvent` in `packages/shared/src/events.ts` gains these types and fields.

```ts
// New event types on the run's stream.
type: 'text_delta'     // stage, turn: string; text: string; live bus only, never written to the run file
type: 'tool_result'    // stage, tool_use_id: string; ok: boolean; text: string (truncated to 4000 chars)
type: 'stage_stopped'  // stage; by: number (user id)
type: 'stage_skipped'  // stage; by: number
type: 'stage_revised'  // stage; by: number; text: string; restarted: string[] (stage ids reset after it)
type: 'stage_held'     // stage; by: number; text: string; intervention_id: number; delivered: boolean

// New fields on existing events.
tool_use_id?: string;  // on 'tool', so a row can pair call and result
turn?: string;         // on 'text', matching the deltas that preceded it
stage?: string;        // on 'human', which today carries none
```

`StageState.status` in `packages/server/src/services/runner/state.ts` gains `'stopped'` and `'skipped'`.

### API

Per-stage routes under a run, all in `packages/server/src/routes/runs.ts`, each validated through `validate.ts` and each calling one runner function.

```ts
POST   /runs/:id/stages/:stageId/say     { text: string }   -> StageSayResult
POST   /runs/:id/stages/:stageId/stop                       -> { ok: true }
POST   /runs/:id/stages/:stageId/skip                       -> { ok: true }
POST   /runs/:id/stages/:stageId/resume                     -> { ok: true }
DELETE /runs/:id/held/:interventionId                       -> { ok: true }

interface StageSayResult {
  delivery: 'now' | 'boundary' | 'revise' | 'held';
  restarted: string[];   // stage ids reset when delivery is 'revise'
  message_id?: number;   // now, boundary: the run_messages row
  intervention_id?: number; // held: the row DELETE withdraws
}
```

`StageSayResult` and the request body live in `packages/shared/src/api.ts`.
The action routes answer `{ ok: true }` like every sibling action route and the client refetches, a run's not-found and wrong-state errors map to 404 and 409, and a non-member gets the 404 the existing membership check gives.
`SayRequest`, `SAY_MODES` and `ComposerState` stay for the pre-run spec box and the API, but the Chat tab stops calling them once a run exists.

### Data

One migration, `0054-interventions-stage`, adds a nullable `stage_id TEXT` column to `run_interventions`.
A row with a stage id is drained only when that stage starts; a row without one keeps today's next-boundary behaviour.
`packages/server/src/db/rows.ts` is updated in the same step.

## The stream

Interactive stage runs pass `--include-partial-messages` to the CLI.
`processLine` in `packages/server/src/services/claude.ts` learns three more shapes.

- A `stream_event` carrying a `content_block_delta` with a `text_delta` becomes `{ type: 'text_delta', turn, text }`.
  The turn key is the message id from the stream plus the block index, and the complete `text` event carries the same key.
  The runner gathers deltas for a hundred milliseconds, puts one event on the live bus, and never appends them to the run file.
  The complete `text` event that follows is written as today, so a reload shows the same thread a live viewer saw.
- A `tool_use` block keeps its `tool_use_id` on the `tool` event.
- A `tool_result` block becomes `{ type: 'tool_result', tool_use_id, ok, text }` whether or not it is an error.
  The text is truncated to 4000 characters before it is written.
  The `tool_error` event stays for compatibility with the Runs tab until step 7 folds it in.

`emitRunEvent` in `packages/server/src/services/runner/events.ts` gains a `transient` flag for bus-only events.
`sendToRun` in `runner/messages.ts` puts the stage id on the `human` event it emits.

## The runner

Five operations in `packages/server/src/services/runner/`, each reusing what is there.

- **`sayToStage(runId, stageId, text, userId)`** in a new `stageChat.ts`.
  If the stage is live in `liveSession`, the text goes through `sendToRun` as today and the result is `now`.
  If the stage is running but not live, `sendToRun` queues it as today and the result is `boundary`.
  If the stage is pending, it inserts a `run_interventions` row with the stage id, emits `stage_held`, and the result is `held`.
  Otherwise, for a stage that is done, failed, stopped or waiting at its gate, it revises: see below.
- **Revise**, inside `stageChat.ts`.
  It supersedes any open gate question on the stage, signals stop to whatever stage is running, awaits the execute loop's exit, resets the stages after the revised one, marks the revised stage running, emits `stage_revised`, and restarts `execute` from that index with `resume` set to the stage's saved `session_id` and the text as the first user turn.
  The run's own worktree and branch are untouched, the same as a replan today; the later stages rerun on top of whatever the tree holds.
  A finished run in review is revised the same way as long as its worktree exists; `taskChat.route` sends the `change` action here instead of `requestFollowUp` in that case.
- **`stopStage(runId, stageId, userId)`** in `lifecycle.ts`.
  A new primitive, not `abortRun`: it kills the stage's process, sets the stage stopped and the run waiting, makes the execute loop return without failing the run, and emits `stage_stopped`.
  The stage keeps its `session_id`; the task is not held.
- **`skipStage(runId, stageId, userId)`** in `lifecycle.ts`.
  Stops the stage if it runs, sets it skipped, emits `stage_skipped`, and restarts `execute` from the next stage.
- **`resumeStage(runId, stageId)`** in `lifecycle.ts`.
  Restarts `execute` at a stopped stage with `resume` set to its `session_id` and no new user turn.

Stage operations on one run are serialised through a per-run lock in `stageChat.ts`, so two people revising, stopping or skipping the same run at once queue rather than interleave.
The dashboard service counts stopped stages into the Waiting on You tile alongside open questions, and the tile's line names the stage and the task.

`resetStagesFrom` in `interventions.ts` also clears `rounds`, `subtasks`, `report_doc_id`, `pending_repos`, `retarget_repos` and `retarget_carry`, so a revised Verify does not show last round's verdicts.
`drainInterventions` delivers the rows addressed to the starting stage as its first user messages and marks each `stage_held` event delivered.

Sessions are shared between adjacent stages on the same model (`continueFromPreviousStage` in `stage.ts`).
Resuming "the plan agent" may therefore resume a session that already holds the implement turns.
That is correct: the agent sees everything that happened and the new instruction, and the chat shows the "continued from" line so the reader knows.

## The steps

All on one branch, `friday/task-chat`, in a worktree `C:\Users\Jwal\Desktop\Friday-task-chat`.
Steps 1 to 3 touch disjoint server files and run at the same time.
Steps 4 to 6 touch disjoint web files and run at the same time once step 0 exists.
Step 7 integrates them, step 8 verifies in a sandbox, step 9 writes the docs.

| Step | What | Files | Model |
|---|---|---|---|
| 0 | This document, the worktree, the shared types in `events.ts` and `api.ts`, the stage status union, the migration and `rows.ts` | `docs/`, `packages/shared/src/`, `runner/state.ts`, `db/migrations.ts`, `db/rows.ts` | the session |
| 1 | The stream: partial messages flag, `text_delta` with turn keys and coalescing, `tool_result`, `tool_use_id`, the `transient` flag, the stage on `human`, fake Claude scripts and tests | `services/claude.ts`, `runner/events.ts`, `runner/stage.ts`, `runner/messages.ts`, `claude.test.ts`, `test/fixtures.ts` | sonnet |
| 2 | The runner: `sayToStage` with revise, `stopStage`, `skipStage`, `resumeStage`, the extended reset, stage-addressed interventions, the follow-up hand-off, tests through the runner fixtures | `runner/stageChat.ts`, `runner/lifecycle.ts`, `runner/interventions.ts`, `runner/questions.ts`, `taskChat.ts`, `runner/*.test.ts` | opus |
| 3 | The routes: the five endpoints with zod schemas and route tests | `routes/runs.ts`, `routes/runs.test.ts` | sonnet |
| 4 | The stage strip, the run picker and the stage controls | `tabs/chat/StageStrip.tsx`, `tabs/chat/StageControls.tsx`, tests | sonnet |
| 5 | The stage chat: slicing the event stream per stage, the streaming bubble keyed by turn, tool rows with expansion, stage and judge lines, held-message markers with Withdraw | `tabs/chat/StageChat.tsx`, `tabs/chat/ToolRow.tsx`, `tabs/chat/buildStageThread.ts`, `hooks.ts`, tests | opus |
| 6 | The box: one text area, the per-stage label and the four helper lines, the call to say, the pre-run spec box kept | `tabs/chat/StageBox.tsx`, `composer/TaskComposer.tsx`, tests | sonnet |
| 7 | Integration: `ChatTab.tsx` assembles strip, controls, chat and box; the plan gate and review cards placed; deep links mapped; `tool_error` folded into `tool_result` on the Runs tab; the four checks; one commit per step | everything | the session |
| 8 | Sandbox pass on a copy of the live database on port 4622 with the fake Claude, driven with Playwright: a stage streaming, a tool row expanded, a message into a running stage, a revise on Plan while Implement runs, a held message on Verify withdrawn and re-sent, Stop then Resume, Skip, a revise on a run in review, at desktop and phone widths; plus the size of the largest live run's event file and its first fetch after `tool_result` lands, so lazy loading of result bodies is decided on a number | scratchpad | sonnet |
| 9 | `docs/architecture.md` sections on the runner and the web layout | `docs/` | haiku |

**Status:** every step landed on friday/task-chat by 2026-09-14 at 48dd329, each reviewed; the whole-branch review's findings were fixed and re-reviewed clean; three parked minors are listed in the merge request. Not merged; the live instance has not been restarted onto it.

Agents never commit; the session gates and commits each step.

## Verification

Every step: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, all green.

Step 1 proves streaming with a fake Claude script that emits `stream_event` lines before the `assistant` message and asserts coalesced `text_delta` events on the bus, each carrying the turn key of the `text` event that follows, and none in the run file.

Step 2 proves each delivery: a live stage receives the text on stdin; a reattached stage without stdin queues it for the boundary; a finished Plan stage is resumed with its saved session id, its open gate is superseded, and Implement, Verify and Sync are reset to pending with their rounds cleared; a pending Verify stage receives the held text as its first user message when it starts; a withdrawn held message is never delivered; a stopped stage leaves the run waiting and the task not held, keeps its session id and resumes; a run in review with a worktree is revised rather than followed up.

Step 2 also proves the sequencing: a revise issued while Implement runs waits for that stage's process to exit and the loop to return before the revised stage starts, and only one execute loop exists for the run afterwards.

After the merge, on the live instance: open a running task, watch a stage type, expand a tool row and read its output, send a message and see the agent answer it in the same bubble stream, then open the Runs tab and confirm the transcript matches.

## Out of scope

- The voice assistant and its warm session pool; stage runs keep the current spawner.
- The Runs tab beyond folding `tool_error` into `tool_result`.
- Product tasks: a lead run shows its own stages, and child runs are reached through the Runs tab as today.
- Thinking blocks in the chat.
- Editing a sent message; only a held one can be withdrawn.
- Pre-loading messages per stage before the first run.
- Removing the discussion agent's service, `SayRequest` modes or `ComposerState`; they stay until the pre-run box is redesigned.
