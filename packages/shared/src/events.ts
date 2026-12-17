// The agent event stream and the SSE envelopes that carry it.
//
// packages/server/src/sse.ts writes these onto the wire and packages/web/src/App.tsx
// re-broadcasts each one unchanged as a `friday:<type>` CustomEvent, so the shapes
// here are the contract between the two.

// One line of the agent event stream: a run's transcript (GET /api/runs/:id/events, and
// the 'run_event' SSE backfill below), and the same shapes reused for chat, plan-mode and
// draft-generation turns. The server's event vocabulary is large and keeps growing, so only
// the handful of fields the UI actually reads off specific event types are named here.
//
// This is deliberately one flat interface with everything optional, not a `type`-discriminated
// union: a union needs its catch-all member's `type` to be the general `string` (any event type
// the union does not name still has to type-check), and once one member's discriminant is that
// wide, TypeScript can no longer rule that member out inside a `switch (e.type)` case - every
// field read back resolves to `unknown` even on the named members. A flat shape gives real
// field types with no such gotcha; unlisted fields still fall through the index signature.
export interface RunEvent {
  type: string;
  ts?: string;
  key?: string | number;
  role?: string; // 'implementer' | 'judge', on events a sub-agent role can produce
  name?: string; // tool
  detail?: string; // tool
  text?: string; // text, tool_error, human, note
  author?: string; // human
  status?: string; // human
  note?: string; // human
  question?: string; // question
  // The questions row the `question` event parked the run on, so a client can
  // jump straight to answering it rather than looking the run up first.
  question_id?: number; // question
  // True when the question is the counter agent's to answer rather than a
  // person's (an Autopilot task, or an 'agent'-gated stage): nobody is being
  // asked yet, so a listener that would summon a person stays quiet. A park
  // reaches them through the notification autopilot.ts sends instead.
  deciding?: boolean; // question
  answer?: string; // answer
  title?: string; // stage_start, and the draft's own title on a draft `ready`
  // The ticket the run is for, carried on the events that end a run or park it,
  // so a listener that only hears the stream - the voice assistant's proactive
  // announcer - can name it without a round trip.
  task_title?: string | null; // question, run_done, run_failed, run_canceled
  // Who pressed Start, so that announcer can tell "your run finished" from
  // somebody else's.
  started_by?: number | null; // run_done, run_failed, run_canceled
  stage?: string; // stage_start
  model?: string; // stage_start, check_start, check_escalated
  // The rung of the project's model ladder the stage's model and effort came
  // from, or null when the stage named a model outright - see
  // docs/workflow-simplification-plan.md, Phase 3.
  rung?: string | null; // stage_start
  // The task's effort level when the stage started, which is what shifted the
  // rung up or down - so the timeline can say which level produced the choice.
  effort_level?: string; // stage_start
  attempt?: number; // stage_start, stage_failed
  resumed?: boolean; // stage_start
  summary?: string; // stage_done, stage_failed, check_result
  error?: string; // stage_failed, run_failed
  round?: number; // check_start, check_result, check_escalated
  kind?: string; // check_start, check_result
  command?: string; // check_start
  verdict?: string; // check_result
  effort?: string | null; // stage_start, check_escalated
  lessons?: { tier?: string; lesson?: string }[]; // memory
  workflow?: string; // run_started
  branch?: string; // run_started
  input?: string; // run_started
  pr_url?: string; // run_done
  // finalize_sync: what merging the base branch into the task branch did, just
  // before the pull request (docs/workflow-simplification-plan.md, Phase 1a). A
  // clean merge is `merged`; a branch with nothing to take is
  // `already_up_to_date`; a merge that conflicted or left the check red is
  // `conflicted`, and `merged` too once the sync stage settled it.
  merged?: boolean; // finalize_sync
  conflicted?: boolean; // finalize_sync
  already_up_to_date?: boolean; // finalize_sync
  base?: string; // finalize_sync
  reason?: string; // run_canceled
  costUsd?: number; // result
  // The per-stage chat (docs/task-chat-plan.md). A stage's tab renders its slice
  // of this stream, so every event it shows has to name its stage - `stage`
  // above is set on these too, `human` included.
  //
  // text_delta: a piece of the agent's text as it types, coalesced on the
  // server and put on the live bus only, never written to the run file. `turn`
  // pairs the deltas with the complete `text` event that settles them.
  turn?: string; // text_delta, text
  // tool / tool_result: the CLI's id for one tool call, so a row can pair the
  // call with what came back. tool_result carries the outcome whether or not it
  // was an error, its text truncated on the way in.
  tool_use_id?: string; // tool, tool_result
  ok?: boolean; // tool_result, result
  // stage_stopped, stage_skipped, stage_revised, stage_held: who did it.
  by?: number | null;
  // stage_revised: the ids of the stages reset to pending behind the revised one.
  restarted?: string[];
  // stage_held: the run_interventions row holding the words until the stage
  // starts, and whether it has been delivered yet.
  intervention_id?: number;
  delivered?: boolean;
  // stage_held: the person took the message back before its stage ever read it.
  withdrawn?: boolean;
  // stage_held: the stage these words were waiting for will never run - the run
  // ended, or the stage was skipped - so they were never delivered.
  expired?: boolean;
  // human, stage_held, stage_revised: the files sent with the words from a
  // stage's box, so its chat can show them beside what was said.
  attachments?: SaidAttachment[];
  [key: string]: unknown;
}

// A file that went out with a message, as a chat bubble shows it: enough to name
// it and link to GET /attachments/:id, not the whole attachments row.
export interface SaidAttachment {
  id: number;
  filename: string;
  media_type: string;
}

// The live-update SSE payload for one agent event, as dispatched on `window` under
// `friday:run_event` (see packages/server/src/sse.ts). LiveUpdates in App.tsx re-broadcasts
// the server's SSE message detail unchanged, so this mirrors that message shape exactly.
export interface RunEventMessage {
  type: 'run_event';
  run_id: number;
  task_id: number;
  project_id: number;
  event: RunEvent;
}

// The same live payload for a chat turn, dispatched as `friday:chat_event`.
export interface ChatEventMessage {
  type: 'chat_event';
  session_id: number;
  project_id: number;
  event: RunEvent;
}

// A whiteboard (plan-mode) turn, dispatched as `friday:plan_event`.
export interface PlanEventMessage {
  type: 'plan_event';
  session_id: number;
  project_id: number;
  event: RunEvent;
}

// "Generate with AI", dispatched as `friday:draft_event`. The draft is a persisted
// row every tab can see, so the scope is its id. `kind` is 'workflow' when the draft
// being written is a workflow rather than a task; absent for a task draft.
//
// Besides the agent's own transcript events, a finished task draft sends one
// `{ type: 'ready', title }` (step 6.2) so a listener that cares about this one
// draft can tell it is done, and what to call it, without refetching.
export interface DraftEventMessage {
  type: 'draft_event';
  draft_id: number;
  project_id: number;
  kind?: string;
  event: RunEvent;
}

// Live activity of an operator job. Jobs belong to one person, so this is
// delivered by user, not by project membership.
export interface JobEventMessage {
  type: 'job_event';
  job_id: number;
  user_id: number;
  event: RunEvent;
}

// What a `state` event is about, when the emitter knows. A client uses it to
// refetch only the queries that could have changed, and the server uses the
// project_id to decide who is allowed to hear about it at all. An event with no
// scope means "something changed that the emitter could not attribute": it goes
// to every connection and every client refetches everything, as it always did.
export interface StateScope {
  project_id?: number;
  task_id?: number;
}

// Persisted data changed somewhere; clients refetch what the scope covers.
export interface StateMessage {
  type: 'state';
  scope?: StateScope;
}

// Everything a client can read off the SSE stream.
export type SseMessage =
  StateMessage | RunEventMessage | ChatEventMessage | PlanEventMessage | DraftEventMessage | JobEventMessage;
