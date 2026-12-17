import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { RunEvent } from '../../api';
import { emitLive } from '../../live';
import { useRunEvents } from './hooks';

// useRunEvents holds a run's stream for whatever is rendering it. Deltas are the
// reason it needs a rule of its own: a stage that writes a paragraph puts
// hundreds of `text_delta` events on the bus for one turn, and appending each
// one would grow this array with events that only ever mattered as the piece of
// text they carried (docs/task-chat-plan.md, "The stream").

function live(event: RunEvent, runId = 5) {
  emitLive({ type: 'run_event', run_id: runId, task_id: 1, project_id: 1, event });
}

async function mounted(runId: number | null = 5) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, status: 200, json: async () => [] }) as Response),
  );
  const hook = renderHook(() => useRunEvents(runId));
  // The initial fetch replaces the list wholesale; let it land before anything
  // arrives on the bus, or the test would be racing it rather than the hook.
  await act(async () => {});
  return hook;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useRunEvents', () => {
  it('folds a turn of deltas into one event instead of keeping every chunk', async () => {
    const { result } = await mounted();

    act(() => {
      live({ type: 'text_delta', stage: 'implement', turn: 'm1', text: 'Look' });
      live({ type: 'text_delta', stage: 'implement', turn: 'm1', text: 'ing at' });
      live({ type: 'text_delta', stage: 'implement', turn: 'm1', text: ' the tests' });
    });

    expect(result.current).toHaveLength(1);
    expect(result.current[0]).toMatchObject({ type: 'text_delta', turn: 'm1', text: 'Looking at the tests' });
  });

  it('keeps a delta that is not the newest event in its own place', async () => {
    const { result } = await mounted();

    act(() => {
      live({ type: 'text_delta', turn: 'm1', text: 'one' });
      live({ type: 'tool', tool_use_id: 't1', name: 'Read' });
      live({ type: 'text_delta', turn: 'm1', text: 'two' });
    });

    expect(result.current.map(e => e.type)).toEqual(['text_delta', 'tool', 'text_delta']);
  });

  it('settles a turn where it started, dropping the deltas it replaces', async () => {
    const { result } = await mounted();

    act(() => {
      live({ type: 'text_delta', turn: 'm1', text: 'Look' });
      live({ type: 'tool', tool_use_id: 't1', name: 'Read' });
      live({ type: 'text_delta', turn: 'm1', text: 'ing' });
      live({ type: 'text', turn: 'm1', text: 'Looking at the tests.' });
    });

    // The bubble keeps the place it was typed in: appending the settled text
    // instead would drop it below whatever landed while the agent was writing.
    expect(result.current.map(e => e.type)).toEqual(['text', 'tool']);
    expect(result.current[0]).toMatchObject({ text: 'Looking at the tests.' });
  });

  it('leaves the other turn alone when one turn settles', async () => {
    const { result } = await mounted();

    act(() => {
      live({ type: 'text_delta', turn: 'm1', text: 'first' });
      live({ type: 'text_delta', turn: 'm2', text: 'second' });
      live({ type: 'text', turn: 'm1', text: 'first turn' });
    });

    expect(result.current.map(e => e.turn)).toEqual(['m1', 'm2']);
    expect(result.current[0]).toMatchObject({ type: 'text', text: 'first turn' });
  });

  it('appends a settled turn that never streamed', async () => {
    const { result } = await mounted();

    act(() => {
      live({ type: 'tool', tool_use_id: 't1', name: 'Read' });
      live({ type: 'text', turn: 'm1', text: 'no deltas came' });
    });

    expect(result.current.map(e => e.type)).toEqual(['tool', 'text']);
  });

  it('appends everything else as it comes', async () => {
    const { result } = await mounted();

    act(() => {
      live({ type: 'stage_start', stage: 'implement' });
      live({ type: 'tool', tool_use_id: 't1', name: 'Read' });
      live({ type: 'stage_done', stage: 'implement' });
    });

    expect(result.current.map(e => e.type)).toEqual(['stage_start', 'tool', 'stage_done']);
  });

  it('ignores a run that is not the one being watched', async () => {
    const { result } = await mounted(5);

    act(() => live({ type: 'text', turn: 'm1', text: 'elsewhere' }, 6));

    expect(result.current).toEqual([]);
  });
});
