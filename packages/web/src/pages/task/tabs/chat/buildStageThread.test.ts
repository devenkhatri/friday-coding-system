import { describe, expect, it } from 'vitest';
import type { RunEvent } from '../../../../api';
import { buildStageThread, type StageThreadItem } from './buildStageThread';

// The stage chat's model: one stage's slice of a run's event stream, in the
// order it happened (docs/task-chat-plan.md, "The stage chat"). Pure, so every
// rule below is asserted on the items themselves rather than through a render.

const ev = (e: Partial<RunEvent> & { type: string }): RunEvent => ({ stage: 'implement', ...e });

const kinds = (items: StageThreadItem[]) => items.map(i => i.kind);

function lines(items: StageThreadItem[]): string[] {
  return items.flatMap(i => (i.kind === 'line' ? [i.text] : []));
}

function assistantAt(items: StageThreadItem[], index: number) {
  const item = items[index];
  if (item?.kind !== 'assistant') throw new Error(`item ${index} is ${item?.kind}, not an assistant turn`);
  return item;
}

function toolsAt(items: StageThreadItem[], index: number) {
  const item = items[index];
  if (item?.kind !== 'tools') throw new Error(`item ${index} is ${item?.kind}, not a tool group`);
  return item;
}

describe('buildStageThread: which events belong to the stage', () => {
  it('keeps only this stage and drops run-level events that name no stage', () => {
    const items = buildStageThread(
      [
        ev({ type: 'run_started', stage: undefined }),
        ev({ type: 'text', turn: 'a', text: 'mine', stage: 'implement' }),
        ev({ type: 'text', turn: 'b', text: 'not mine', stage: 'verify' }),
      ],
      'implement',
    );

    expect(items).toHaveLength(1);
    expect(assistantAt(items, 0).text).toBe('mine');
  });

  it('gives every item a key of its own', () => {
    const items = buildStageThread(
      [
        ev({ type: 'human', text: 'one', author: 'Jwal' }),
        ev({ type: 'human', text: 'two', author: 'Jwal' }),
        ev({ type: 'stage_start' }),
        ev({ type: 'stage_done' }),
      ],
      'implement',
    );

    expect(new Set(items.map(i => i.key)).size).toBe(items.length);
  });
});

describe('buildStageThread: the agent typing', () => {
  it('folds a turn of deltas into one streaming bubble', () => {
    const items = buildStageThread(
      [
        ev({ type: 'text_delta', turn: 'm1:0', text: 'Look' }),
        ev({ type: 'text_delta', turn: 'm1:0', text: 'ing at' }),
        ev({ type: 'text_delta', turn: 'm1:0', text: ' the tests' }),
      ],
      'implement',
    );

    expect(items).toHaveLength(1);
    expect(assistantAt(items, 0)).toMatchObject({ turn: 'm1:0', text: 'Looking at the tests', streaming: true });
  });

  it('settles the bubble when the complete text for that turn lands', () => {
    const items = buildStageThread(
      [
        ev({ type: 'text_delta', turn: 'm1:0', text: 'Look' }),
        ev({ type: 'text_delta', turn: 'm1:0', text: 'ing' }),
        ev({ type: 'text', turn: 'm1:0', text: 'Looking at the tests.' }),
      ],
      'implement',
    );

    expect(items).toHaveLength(1);
    expect(assistantAt(items, 0)).toMatchObject({ text: 'Looking at the tests.', streaming: false });
  });

  it('keeps two turns apart when their deltas interleave', () => {
    const items = buildStageThread(
      [
        ev({ type: 'text_delta', turn: 'm1:0', text: 'first' }),
        ev({ type: 'text_delta', turn: 'm2:0', text: 'second' }),
        ev({ type: 'text_delta', turn: 'm1:0', text: ' one' }),
        ev({ type: 'text', turn: 'm2:0', text: 'second one' }),
      ],
      'implement',
    );

    expect(items).toHaveLength(2);
    expect(assistantAt(items, 0)).toMatchObject({ turn: 'm1:0', text: 'first one', streaming: true });
    expect(assistantAt(items, 1)).toMatchObject({ turn: 'm2:0', text: 'second one', streaming: false });
  });

  it('shows a settled text block that never streamed', () => {
    const items = buildStageThread([ev({ type: 'text', text: 'All done.' })], 'implement');

    expect(assistantAt(items, 0)).toMatchObject({ text: 'All done.', streaming: false });
  });

  it('labels the check loop judge', () => {
    const items = buildStageThread([ev({ type: 'text', turn: 'j1', text: 'Reviewing.', role: 'judge' })], 'implement');

    expect(assistantAt(items, 0).role).toBe('judge');
  });
});

describe('buildStageThread: tool calls', () => {
  it('groups contiguous calls and pairs each with its result', () => {
    const items = buildStageThread(
      [
        ev({ type: 'tool', tool_use_id: 't1', name: 'Read', detail: 'src/a.ts' }),
        ev({ type: 'tool_result', tool_use_id: 't1', ok: true, text: 'the file' }),
        ev({ type: 'tool', tool_use_id: 't2', name: 'Edit', detail: 'src/a.ts' }),
        ev({ type: 'tool_result', tool_use_id: 't2', ok: false, text: 'no match' }),
      ],
      'implement',
    );

    expect(items).toHaveLength(1);
    expect(toolsAt(items, 0).calls).toEqual([
      { id: 't1', name: 'Read', detail: 'src/a.ts', status: 'ok', result: 'the file' },
      { id: 't2', name: 'Edit', detail: 'src/a.ts', status: 'error', result: 'no match' },
    ]);
  });

  it('starts a new group when anything else happens in between', () => {
    const items = buildStageThread(
      [
        ev({ type: 'tool', tool_use_id: 't1', name: 'Read', detail: 'a' }),
        ev({ type: 'text', turn: 'm1', text: 'Now editing.' }),
        ev({ type: 'tool', tool_use_id: 't2', name: 'Edit', detail: 'a' }),
      ],
      'implement',
    );

    expect(kinds(items)).toEqual(['tools', 'assistant', 'tools']);
  });

  it('reads a call with no result yet as running', () => {
    const items = buildStageThread(
      [ev({ type: 'tool', tool_use_id: 't1', name: 'Bash', detail: 'npm test' })],
      'implement',
    );

    expect(toolsAt(items, 0).calls[0]).toEqual({ id: 't1', name: 'Bash', detail: 'npm test', status: 'running' });
  });

  it('keys a group by the call it opens with, so pruning an earlier event cannot move it', () => {
    // What useRunEvents does to the list when a turn settles: the deltas go and
    // the complete text takes the first one's place. Every event after the
    // second delta shifts, so a key built from an array index would name a
    // different group after the prune - and React would remount the row a
    // reader had just opened (docs/task-chat-plan.md, "The stream").
    const streaming = [
      ev({ type: 'text_delta', turn: 'm1', text: 'Look' }),
      ev({ type: 'human', text: 'careful there', author: 'Jwal' }),
      ev({ type: 'text_delta', turn: 'm1', text: 'ing' }),
      ev({ type: 'tool', tool_use_id: 't1', name: 'Read', detail: 'a' }),
      ev({ type: 'tool', tool_use_id: 't2', name: 'Edit', detail: 'a' }),
    ];
    const settled = [
      ev({ type: 'text', turn: 'm1', text: 'Looking' }),
      ev({ type: 'human', text: 'careful there', author: 'Jwal' }),
      ev({ type: 'tool', tool_use_id: 't1', name: 'Read', detail: 'a' }),
      ev({ type: 'tool', tool_use_id: 't2', name: 'Edit', detail: 'a' }),
    ];

    const before = buildStageThread(streaming, 'implement');
    const after = buildStageThread(settled, 'implement');

    const groupKey = (items: StageThreadItem[]) => items.find(i => i.kind === 'tools')?.key;
    expect(groupKey(before)).toBe('tools-t1');
    expect(groupKey(after)).toBe(groupKey(before));
  });

  it('keeps one run of calls together across an event that draws nothing', () => {
    const items = buildStageThread(
      [
        ev({ type: 'tool', tool_use_id: 't1', name: 'Read', detail: 'a' }),
        ev({ type: 'result', costUsd: 0.12 }),
        ev({ type: 'tool', tool_use_id: 't2', name: 'Edit', detail: 'a' }),
      ],
      'implement',
    );

    expect(items).toHaveLength(1);
    expect(toolsAt(items, 0).calls.map(c => c.id)).toEqual(['t1', 't2']);
  });

  it('takes a call once, however many times the stream delivers it', () => {
    const items = buildStageThread(
      [
        ev({ type: 'tool', tool_use_id: 't1', name: 'Read', detail: 'a' }),
        ev({ type: 'tool', tool_use_id: 't1', name: 'Read', detail: 'a' }),
      ],
      'implement',
    );

    expect(items).toHaveLength(1);
    expect(toolsAt(items, 0).calls).toHaveLength(1);
  });

  it('keeps a judge group apart from the implementer that preceded it', () => {
    const items = buildStageThread(
      [
        ev({ type: 'tool', tool_use_id: 't1', name: 'Read', detail: 'a' }),
        ev({ type: 'tool', tool_use_id: 't2', name: 'Read', detail: 'b', role: 'judge' }),
      ],
      'implement',
    );

    expect(items).toHaveLength(2);
    expect(toolsAt(items, 0).role).toBeUndefined();
    expect(toolsAt(items, 1).role).toBe('judge');
  });

  it('ignores the legacy tool_error when the call already has a result', () => {
    const items = buildStageThread(
      [
        ev({ type: 'tool', tool_use_id: 't1', name: 'Bash', detail: 'npm test' }),
        ev({ type: 'tool_result', tool_use_id: 't1', ok: true, text: 'passed' }),
        ev({ type: 'tool_error', tool_use_id: 't1', text: 'stderr noise' }),
      ],
      'implement',
    );

    expect(toolsAt(items, 0).calls[0]).toMatchObject({ status: 'ok', result: 'passed' });
  });

  it('falls back to the legacy tool_error when no result came', () => {
    const items = buildStageThread(
      [
        ev({ type: 'tool', tool_use_id: 't1', name: 'Bash', detail: 'npm test' }),
        ev({ type: 'tool_error', text: 'command not found' }),
      ],
      'implement',
    );

    expect(toolsAt(items, 0).calls[0]).toMatchObject({ status: 'error', result: 'command not found' });
  });
});

describe('buildStageThread: what a person said', () => {
  it('reads a human message with its author', () => {
    const items = buildStageThread(
      [ev({ type: 'human', text: 'use zod', author: 'Jwal', ts: '2026-09-13T10:00:00Z' })],
      'implement',
    );

    expect(items[0]).toMatchObject({ kind: 'human', text: 'use zod', author: 'Jwal', ts: '2026-09-13T10:00:00Z' });
  });

  it('holds a message for a stage that has not started, then delivers it in place', () => {
    const held = buildStageThread(
      [ev({ type: 'stage_held', text: 'check the migration', intervention_id: 7, delivered: false })],
      'implement',
    );
    expect(held[0]).toMatchObject({ kind: 'held', text: 'check the migration', interventionId: 7, state: 'held' });

    const delivered = buildStageThread(
      [
        ev({ type: 'stage_held', text: 'check the migration', intervention_id: 7, delivered: false }),
        ev({ type: 'stage_held', intervention_id: 7, delivered: true }),
      ],
      'implement',
    );
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ kind: 'held', text: 'check the migration', state: 'delivered' });
  });

  it('marks a withdrawn held message rather than dropping it', () => {
    const items = buildStageThread(
      [
        ev({ type: 'stage_held', text: 'never mind', intervention_id: 9, delivered: false }),
        ev({ type: 'stage_held', intervention_id: 9, withdrawn: true }),
      ],
      'implement',
    );

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'held', state: 'withdrawn', text: 'never mind' });
  });

  // A held message whose stage will never run: the run ended before reaching
  // it, or somebody passed the stage over. It has to stop promising delivery.
  it('marks a held message whose stage never ran as not delivered', () => {
    const items = buildStageThread(
      [
        ev({ type: 'stage_held', text: 'watch the migration', intervention_id: 11, delivered: false }),
        ev({ type: 'stage_held', intervention_id: 11, delivered: false, expired: true }),
      ],
      'implement',
    );

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'held', state: 'expired', text: 'watch the migration' });
  });

  // A message the stage in flight could not take live waits for the next stage
  // boundary. Both events carry the run_messages row's id as `key`, so the
  // second settles the first bubble instead of drawing another one.
  it('shows a message nothing was listening for as queued, then settles it in place', () => {
    const queued = buildStageThread(
      [ev({ type: 'human', key: 'msg-4', who: 'Jwal', text: 'use zod', status: 'queued' })],
      'implement',
    );
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ kind: 'human', text: 'use zod', author: 'Jwal', state: 'queued' });

    const delivered = buildStageThread(
      [
        ev({ type: 'human', key: 'msg-4', who: 'Jwal', text: 'use zod', status: 'queued' }),
        ev({ type: 'human', key: 'msg-4', text: 'use zod', status: 'delivered' }),
      ],
      'implement',
    );
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ kind: 'human', text: 'use zod', author: 'Jwal', state: 'delivered' });
  });

  it('leaves a message handed straight to a live agent with no state of its own', () => {
    const items = buildStageThread([ev({ type: 'human', key: 'msg-9', who: 'Jwal', text: 'use zod' })], 'implement');

    expect(items[0]).toMatchObject({ kind: 'human', text: 'use zod' });
    expect((items[0] as { state?: string }).state).toBeUndefined();
  });
});

// Friday's own protocol markers are how a stage reports its result to the
// runner; a person reading the chat is never meant to see one. The stored
// summary is already cut this way, and the chat renders the raw turn.
describe('buildStageThread: the protocol markers', () => {
  it('cuts the closing marker line out of a settled turn', () => {
    const items = buildStageThread(
      [
        ev({
          type: 'text',
          turn: 'a',
          text: 'Checked the form in the browser.\n\nFRIDAY_STAGE_RESULT {"status":"done","summary":"It works."}',
        }),
      ],
      'implement',
    );

    expect(assistantAt(items, 0).text).toBe('Checked the form in the browser.');
  });

  it('cuts a fenced marker too, and a question marker', () => {
    const items = buildStageThread(
      [
        ev({ type: 'text', turn: 'a', text: 'Done.\n```FRIDAY_STAGE_RESULT {"status":"done"}```' }),
        ev({ type: 'text', turn: 'b', text: 'I need to ask.\nFRIDAY_QUESTION {"question":"which one?"}' }),
      ],
      'implement',
    );

    expect(assistantAt(items, 0).text).toBe('Done.');
    expect(assistantAt(items, 1).text).toBe('I need to ask.');
  });

  it('cuts a marker that arrived split across two deltas', () => {
    const items = buildStageThread(
      [
        ev({ type: 'text_delta', turn: 'a', text: 'All good.\n\nFRIDAY_STAGE_' }),
        ev({ type: 'text_delta', turn: 'a', text: 'RESULT {"status":"done"}' }),
      ],
      'implement',
    );

    expect(assistantAt(items, 0).text).toBe('All good.');
  });
});

describe('buildStageThread: the stage lines', () => {
  it('says how the stage started', () => {
    expect(lines(buildStageThread([ev({ type: 'stage_start' })], 'implement'))).toEqual(['Started']);
    expect(lines(buildStageThread([ev({ type: 'stage_start', attempt: 2 })], 'implement'))).toEqual([
      'Started (attempt 2)',
    ]);
    expect(lines(buildStageThread([ev({ type: 'stage_start', resumed: true })], 'implement'))).toEqual(['Resumed']);
  });

  it('says how the stage ended', () => {
    expect(lines(buildStageThread([ev({ type: 'stage_done', summary: 'ok' })], 'implement'))).toEqual(['Done']);
    expect(lines(buildStageThread([ev({ type: 'stage_failed', error: 'tests red' })], 'implement'))).toEqual([
      'Failed: tests red',
    ]);
    expect(lines(buildStageThread([ev({ type: 'stage_stopped' })], 'implement'))).toEqual(['Stopped by you']);
    expect(lines(buildStageThread([ev({ type: 'stage_skipped' })], 'implement'))).toEqual(['Skipped']);
  });

  it('names the stages a revise restarts', () => {
    const items = buildStageThread(
      [ev({ type: 'stage_revised', text: 'use the shared helper', restarted: ['verify', 'sync'] })],
      'implement',
    );

    expect(lines(items)).toEqual(['Revised: use the shared helper, restarting Verify and Sync']);
  });

  it('says a revise with nothing behind it plainly', () => {
    const items = buildStageThread([ev({ type: 'stage_revised', text: 'one more thing', restarted: [] })], 'implement');

    expect(lines(items)).toEqual(['Revised: one more thing']);
  });

  it('carries a note through as it is', () => {
    const items = buildStageThread(
      [ev({ type: 'note', text: 'Continuing the Plan session for Implement.' })],
      'implement',
    );

    expect(lines(items)).toEqual(['Continuing the Plan session for Implement.']);
  });

  it('says each check round and its verdict', () => {
    const items = buildStageThread(
      [
        ev({ type: 'check_start', round: 3, kind: 'command', command: 'tests' }),
        ev({ type: 'check_result', round: 3, kind: 'command', verdict: 'pass', summary: 'all green' }),
        ev({ type: 'check_start', round: 4, kind: 'judge' }),
        ev({ type: 'check_result', round: 4, kind: 'judge', verdict: 'fail', summary: 'the CSV is unquoted' }),
        ev({ type: 'check_escalated', round: 5, model: 'opus' }),
      ],
      'implement',
    );

    expect(lines(items)).toEqual([
      'Check round 3: tests',
      'Round 3 passed',
      'Check round 4: judge',
      'Round 4 failed: the CSV is unquoted',
      'Round 5: escalated to opus',
    ]);
  });

  it('marks a question and its answer without repeating the gate card', () => {
    const items = buildStageThread(
      [ev({ type: 'question', question: 'Which approach?' }), ev({ type: 'answer', answer: 'the second' })],
      'implement',
    );

    expect(lines(items)).toEqual(['Waiting on you', 'Answered']);
  });

  it('tones a line by what it means', () => {
    const tone = (e: Partial<RunEvent> & { type: string }) => {
      const item = buildStageThread([ev(e)], 'implement')[0];
      return item?.kind === 'line' ? item.tone : null;
    };

    expect(tone({ type: 'stage_done' })).toBe('ok');
    expect(tone({ type: 'stage_failed', error: 'boom' })).toBe('danger');
    expect(tone({ type: 'stage_stopped' })).toBe('warn');
    expect(tone({ type: 'stage_start' })).toBe('info');
  });

  it('leaves an event it has no line for out rather than guessing', () => {
    const items = buildStageThread([ev({ type: 'memory', lessons: [{ tier: 'repo', lesson: 'x' }] })], 'implement');

    expect(items).toEqual([]);
  });
});
