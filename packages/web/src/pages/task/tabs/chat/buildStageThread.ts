import { stripMarkers, type RunEvent, type SaidAttachment } from '../../../../api';
import { stageLine, type StageLineTone } from './stageLines';

// One stage's slice of a run's event stream, as the chat renders it
// (docs/task-chat-plan.md, "The stage chat"). Pure and component-free, the way
// thread/buildThread.ts is: this decides which items exist and in what order,
// StageChat.tsx only draws them.
//
// Every event a stage tab shows carries `stage`; the run-level ones (run_started,
// run_done, memory, result) name none and belong to the Runs tab, not here.

// What has become of a message somebody sent to this stage. 'queued' is one the
// stage in flight could not take live: it waits for the next stage boundary and
// says so until the server reports it delivered (runner/messages.ts). A message
// handed straight to a live agent carries no state at all - it simply arrived.
export type HumanState = 'queued' | 'delivered';

// What has become of a message typed into a stage that had not started.
// 'expired' is one whose stage will now never run - the run ended, or the stage
// was skipped - so the words were never delivered and never can be.
export type HeldState = 'held' | 'delivered' | 'withdrawn' | 'expired';

export type StageThreadItem =
  | {
      kind: 'human';
      key: string;
      text: string;
      author: string;
      ts?: string;
      state?: HumanState;
      attachments?: SaidAttachment[];
    }
  | {
      kind: 'held';
      key: string;
      text: string;
      interventionId: number;
      state: HeldState;
      attachments?: SaidAttachment[];
    }
  | { kind: 'assistant'; key: string; turn: string; text: string; streaming: boolean; role?: 'judge' }
  | { kind: 'tools'; key: string; calls: ToolCall[]; role?: 'judge' }
  | { kind: 'line'; key: string; text: string; tone: StageLineTone; ts?: string };

export interface ToolCall {
  id: string;
  name: string;
  detail: string;
  status: 'running' | 'ok' | 'error';
  result?: string;
}

// A judge's turns land in the same stage stream as the implementer's, so each
// item it produced says so and the chat can label it (the check loop's judge is
// the only role the chat distinguishes; anything else reads as the stage's own
// agent, which is what it is).
function judgeRole(e: RunEvent): 'judge' | undefined {
  return e.role === 'judge' ? 'judge' : undefined;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

// A `human` event written by the server carries `who`; one built from a
// run_messages row carries `author`. Either way the bubble needs a name.
function authorOf(e: RunEvent): string {
  return e.author || str(e.who) || 'You';
}

interface Builder {
  items: StageThreadItem[];
  // The item a turn's deltas are accumulating into, so the next delta appends
  // rather than pushing a second bubble and the settled `text` replaces it in
  // place, wherever in the thread it had landed.
  byTurn: Map<string, Extract<StageThreadItem, { kind: 'assistant' }>>;
  // The same turn's text as the agent actually sent it. The item's own `text`
  // has had Friday's protocol markers cut out of it (stripMarkers), which is
  // what a reader sees; a delta has to append to what came before it rather
  // than to a stripped copy, or a marker split across two deltas would be half
  // gone and half visible for good.
  rawByTurn: Map<string, string>;
  // The same for a held message: one item per intervention, updated by the
  // later `stage_held` events that report it delivered, withdrawn or expired.
  byIntervention: Map<number, Extract<StageThreadItem, { kind: 'held' }>>;
  // And for a message sent to a stage: one bubble per run_messages row, however
  // many `human` events report on it - the one written when it was sent and the
  // one that later says the boundary delivered it (runner/messages.ts).
  byMessage: Map<string, Extract<StageThreadItem, { kind: 'human' }>>;
  // The group still taking tool calls, and the role it belongs to. Any other
  // event closes it, so the rendered order always matches what happened
  // (Transcript.tsx's tool grouping follows the same rule).
  openTools: { item: Extract<StageThreadItem, { kind: 'tools' }>; role?: 'judge' } | null;
  // Every call seen so far by its id, so a result that arrives after another
  // group has opened still lands on the call it belongs to.
  byToolId: Map<string, ToolCall>;
}

function settleCall(call: ToolCall, ok: boolean, result: string): void {
  call.status = ok ? 'ok' : 'error';
  call.result = result;
}

function addTool(b: Builder, e: RunEvent, index: number): void {
  const id = e.tool_use_id ?? `call-${index}`;
  // One call, however many times the stream delivers it: the initial fetch and
  // a live event can both carry the same `tool` event, and a second copy would
  // double the row and hand ToolRow two children with the same key.
  if (b.byToolId.has(id)) return;

  const role = judgeRole(e);
  if (!b.openTools || b.openTools.role !== role) {
    // Keyed by the call the group opens with, never by where that call sits in
    // the array. useRunEvents takes a settled turn's deltas back out of the
    // list, which moves every event after them, and a key that moved with them
    // would remount this row - closing a group a reader had just opened - and
    // leave a `thread-tools-...` anchor pointing at nothing.
    const item: Extract<StageThreadItem, { kind: 'tools' }> = { kind: 'tools', key: `tools-${id}`, calls: [], role };
    b.items.push(item);
    b.openTools = { item, role };
  }
  const call: ToolCall = { id, name: e.name ?? '', detail: e.detail ?? '', status: 'running' };
  b.openTools.item.calls.push(call);
  b.byToolId.set(id, call);
}

// The legacy failure event, which predates tool_use_id and often carries none:
// it belongs to whichever call is still waiting for an answer. A call that a
// `tool_result` already settled ignores it, so a stream carrying both does not
// report a finished call as failed.
function lastRunningCall(b: Builder): ToolCall | undefined {
  return b.openTools?.item.calls.filter(c => c.status === 'running').at(-1);
}

function addAssistant(b: Builder, e: RunEvent, index: number, streaming: boolean): void {
  const turn = e.turn ?? `t-${index}`;
  const existing = b.byTurn.get(turn);
  // A settled `text` event carries the whole turn and replaces what the deltas
  // built; a delta carries only its own piece and appends to them.
  const raw = streaming ? (b.rawByTurn.get(turn) ?? '') + str(e.text) : str(e.text);
  b.rawByTurn.set(turn, raw);
  // Friday's own protocol markers are how a stage reports its result to the
  // runner, not something the agent said to the person reading this - the
  // stored summary is already cut this way (runner/stage.ts's finishStage), and
  // the chat renders the raw turn, so it makes the same cut here.
  const text = stripMarkers(raw).trim();
  if (existing) {
    existing.text = text;
    existing.streaming = streaming;
    return;
  }
  const item: Extract<StageThreadItem, { kind: 'assistant' }> = {
    kind: 'assistant',
    key: `turn-${turn}`,
    turn,
    text,
    streaming,
    role: judgeRole(e),
  };
  b.byTurn.set(turn, item);
  b.items.push(item);
}

// A message sent to this stage. The same run_messages row can be reported twice
// - queued when the stage in flight could not take it live, delivered once the
// next stage boundary folded it in - and both carry the row's id as `key`, so
// the second moves the first bubble's marker along instead of drawing another.
function addHuman(b: Builder, e: RunEvent, index: number): void {
  const key = `human-${e.key ?? index}`;
  const state = e.status === 'queued' || e.status === 'delivered' ? e.status : undefined;
  const existing = b.byMessage.get(key);
  if (existing) {
    if (state) existing.state = state;
    if (str(e.text)) existing.text = str(e.text);
    return;
  }
  const item: Extract<StageThreadItem, { kind: 'human' }> = {
    kind: 'human',
    key,
    text: str(e.text),
    author: authorOf(e),
    ts: e.ts,
    state,
    // Only the event that sent the words carries the files; the one that later
    // settles the bubble leaves them where they are.
    attachments: e.attachments,
  };
  b.byMessage.set(key, item);
  b.items.push(item);
}

function addHeld(b: Builder, e: RunEvent, index: number): void {
  const id = e.intervention_id ?? index;
  const state: HeldState =
    e.withdrawn === true ? 'withdrawn' : e.delivered ? 'delivered' : e.expired === true ? 'expired' : 'held';
  const existing = b.byIntervention.get(id);
  if (existing) {
    existing.state = state;
    if (e.text) existing.text = str(e.text);
    return;
  }
  const item: Extract<StageThreadItem, { kind: 'held' }> = {
    kind: 'held',
    key: `held-${id}`,
    text: str(e.text),
    interventionId: id,
    state,
    attachments: e.attachments,
  };
  b.byIntervention.set(id, item);
  b.items.push(item);
}

export function buildStageThread(events: RunEvent[], stageId: string): StageThreadItem[] {
  const b: Builder = {
    items: [],
    byTurn: new Map(),
    rawByTurn: new Map(),
    byIntervention: new Map(),
    byMessage: new Map(),
    openTools: null,
    byToolId: new Map(),
  };

  events.forEach((e, index) => {
    if (e.stage !== stageId) return;

    // The three that continue an open group rather than closing it: a call, its
    // result, and the legacy error that stands in for a result.
    if (e.type === 'tool') {
      addTool(b, e, index);
      return;
    }
    if (e.type === 'tool_result') {
      const call = e.tool_use_id != null ? b.byToolId.get(e.tool_use_id) : lastRunningCall(b);
      if (call) settleCall(call, e.ok !== false, str(e.text));
      return;
    }
    if (e.type === 'tool_error') {
      const named = e.tool_use_id != null ? b.byToolId.get(e.tool_use_id) : undefined;
      const call = named ?? lastRunningCall(b);
      if (call && call.status === 'running') settleCall(call, false, str(e.text));
      return;
    }

    // Only an event the chat actually draws ends the run of tool calls. An
    // event that draws nothing - a `result`, an init line, whatever the server
    // grows next - leaves the group open, so something nobody can see never
    // splits one run of calls into two identical rows.
    switch (e.type) {
      case 'text_delta':
      case 'text':
        b.openTools = null;
        addAssistant(b, e, index, e.type === 'text_delta');
        return;
      case 'human':
        b.openTools = null;
        addHuman(b, e, index);
        return;
      case 'stage_held':
        b.openTools = null;
        addHeld(b, e, index);
        return;
      default: {
        const line = stageLine(e);
        if (!line) return;
        b.openTools = null;
        b.items.push({ kind: 'line', key: `line-${index}`, text: line.text, tone: line.tone, ts: e.ts });
      }
    }
  });

  return b.items;
}
