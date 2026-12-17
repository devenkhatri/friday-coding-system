import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RunEvent } from '../../../../api';
import { StageChat } from './StageChat';

// The stage chat as a reader sees it: their own words, the agent's as it types,
// its tool calls, and the runner's markers between them
// (docs/task-chat-plan.md, "The stage chat").

const ev = (e: Partial<RunEvent> & { type: string }): RunEvent => ({ stage: 'implement', ...e });

function stubFetch() {
  const calls: { url: string; method: string }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { method?: string } = {}) => {
      calls.push({ url, method: init.method ?? 'GET' });
      return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response;
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('StageChat', () => {
  it('draws a person, the agent, its tools and the runner markers, oldest first', () => {
    render(
      <StageChat
        runId={5}
        stageId="implement"
        events={[
          ev({ type: 'stage_start' }),
          ev({ type: 'human', text: 'use the shared helper', author: 'Jwal' }),
          ev({ type: 'text', turn: 'm1', text: 'A **bold** word' }),
          ev({ type: 'tool', tool_use_id: 't1', name: 'Read', detail: 'src/a.ts' }),
        ]}
      />,
    );

    expect(screen.getByText('Started')).toBeInTheDocument();
    expect(screen.getByText('use the shared helper')).toBeInTheDocument();
    expect(screen.getByText('Jwal')).toBeInTheDocument();
    expect(screen.getByText('bold').tagName).toBe('STRONG');
    expect(screen.getByRole('button', { name: /Read/ })).toBeInTheDocument();
  });

  // Task #141: a runner marker sits on the conversation's left edge with a rule
  // running on from it, not as a caption centred in the column.
  it('draws a runner marker as a left-aligned line, not centred text', () => {
    render(<StageChat runId={5} stageId="implement" events={[ev({ type: 'stage_done' })]} />);

    const line = screen.getByText('Done').parentElement!;
    expect(line).toHaveClass('flex');
    expect(line).not.toHaveClass('text-center');
  });

  it('links the files a message went out with under its words', () => {
    render(
      <StageChat
        runId={5}
        stageId="implement"
        events={[
          ev({
            type: 'human',
            key: 'msg-1',
            text: 'see the screenshot',
            author: 'Jwal',
            attachments: [{ id: 42, filename: 'diff.png', media_type: 'image/png' }],
          }),
          // The later event that settles the bubble carries no files; the ones
          // it went out with stay.
          ev({ type: 'human', key: 'msg-1', text: 'see the screenshot', status: 'delivered' }),
        ]}
      />,
    );

    expect(screen.getByRole('link', { name: /diff\.png/ })).toHaveAttribute('href', '/api/attachments/42');
  });

  it('gives every item the thread id scrollToKey looks for', () => {
    render(<StageChat runId={5} stageId="implement" events={[ev({ type: 'text', turn: 'm1', text: 'hi' })]} />);

    expect(document.getElementById('thread-turn-m1')).toBeInTheDocument();
  });

  it('marks the turn that is still being typed', () => {
    const { rerender } = render(
      <StageChat runId={5} stageId="implement" events={[ev({ type: 'text_delta', turn: 'm1', text: 'thin' })]} />,
    );
    expect(document.querySelector('[data-streaming="true"]')).toBeInTheDocument();

    rerender(
      <StageChat
        runId={5}
        stageId="implement"
        events={[
          ev({ type: 'text_delta', turn: 'm1', text: 'thin' }),
          ev({ type: 'text', turn: 'm1', text: 'thinking' }),
        ]}
      />,
    );
    expect(document.querySelector('[data-streaming="true"]')).toBeNull();
    expect(screen.getByText('thinking')).toBeInTheDocument();
  });

  it('leaves a tool row a reader has opened open when the turn above it settles', async () => {
    const user = userEvent.setup();
    // useRunEvents takes a turn's deltas back out of the list when the complete
    // text lands, so the events around an open tool row move underneath it
    // (docs/task-chat-plan.md, "The stream"). The row has to survive that.
    const streaming = [
      ev({ type: 'text_delta', turn: 'm1', text: 'Look' }),
      ev({ type: 'human', text: 'careful there', author: 'Jwal' }),
      ev({ type: 'text_delta', turn: 'm1', text: 'ing' }),
      ev({ type: 'tool', tool_use_id: 't1', name: 'Bash', detail: 'npm test' }),
      ev({ type: 'tool_result', tool_use_id: 't1', ok: true, text: '12 passed' }),
    ];
    const settled = [
      ev({ type: 'text', turn: 'm1', text: 'Looking' }),
      ev({ type: 'human', text: 'careful there', author: 'Jwal' }),
      ev({ type: 'tool', tool_use_id: 't1', name: 'Bash', detail: 'npm test' }),
      ev({ type: 'tool_result', tool_use_id: 't1', ok: true, text: '12 passed' }),
    ];

    const { rerender } = render(<StageChat runId={5} stageId="implement" events={streaming} />);
    await user.click(screen.getByRole('button', { name: /Bash/ }));
    expect(screen.getByText('12 passed')).toBeInTheDocument();

    rerender(<StageChat runId={5} stageId="implement" events={settled} />);

    expect(screen.getByText('12 passed')).toBeInTheDocument();
  });

  it('says when a held message is delivered, and lets it be withdrawn until then', async () => {
    const calls = stubFetch();
    const onWithdraw = vi.fn();
    const user = userEvent.setup();
    render(
      <StageChat
        runId={5}
        stageId="implement"
        events={[ev({ type: 'stage_held', text: 'check the migration', intervention_id: 7, delivered: false })]}
        onWithdraw={onWithdraw}
      />,
    );

    expect(screen.getByText('Delivered when this stage starts')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Withdraw' }));

    await waitFor(() => expect(onWithdraw).toHaveBeenCalledWith(7));
    expect(calls).toEqual([{ url: '/api/runs/5/held/7', method: 'DELETE' }]);
  });

  it('drops the Withdraw link once the message has been handed over', () => {
    render(
      <StageChat
        runId={5}
        stageId="implement"
        events={[
          ev({ type: 'stage_held', text: 'check the migration', intervention_id: 7 }),
          ev({ type: 'stage_held', intervention_id: 7, delivered: true }),
        ]}
      />,
    );

    expect(screen.getByText('Delivered')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).not.toBeInTheDocument();
  });

  it('says a withdrawn message was withdrawn', () => {
    render(
      <StageChat
        runId={5}
        stageId="implement"
        events={[
          ev({ type: 'stage_held', text: 'never mind', intervention_id: 9 }),
          ev({ type: 'stage_held', intervention_id: 9, withdrawn: true }),
        ]}
      />,
    );

    expect(screen.getByText('Withdrawn')).toBeInTheDocument();
  });

  // The stage these words were waiting for will never run, so the promise has
  // to be taken back rather than left standing for good.
  it('says a held message whose stage never ran was not delivered, with nothing left to withdraw', () => {
    render(
      <StageChat
        runId={5}
        stageId="implement"
        events={[
          ev({ type: 'stage_held', text: 'watch the migration', intervention_id: 11 }),
          ev({ type: 'stage_held', intervention_id: 11, delivered: false, expired: true }),
        ]}
      />,
    );

    expect(screen.getByText('Not delivered: the stage did not run')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).not.toBeInTheDocument();
  });

  // A message nothing was listening for is not lost, and the chat has to say so
  // rather than clear the box and leave a toast that has already gone.
  it('says a queued message is waiting for the boundary, and stops once it lands', () => {
    const { rerender } = render(
      <StageChat
        runId={5}
        stageId="implement"
        events={[ev({ type: 'human', key: 'msg-4', who: 'Jwal', text: 'use zod', status: 'queued' })]}
      />,
    );

    expect(screen.getByText('use zod')).toBeInTheDocument();
    expect(screen.getByText('Waiting for the next stage boundary')).toBeInTheDocument();

    rerender(
      <StageChat
        runId={5}
        stageId="implement"
        events={[
          ev({ type: 'human', key: 'msg-4', who: 'Jwal', text: 'use zod', status: 'queued' }),
          ev({ type: 'human', key: 'msg-4', text: 'use zod', status: 'delivered' }),
        ]}
      />,
    );

    expect(screen.getAllByText('use zod')).toHaveLength(1);
    expect(screen.queryByText('Waiting for the next stage boundary')).not.toBeInTheDocument();
  });

  // The marker a stage ends its turn with is how it reports to the runner, not
  // something it said to the person reading the chat.
  it('never shows the protocol marker in the agent bubble', () => {
    render(
      <StageChat
        runId={5}
        stageId="implement"
        events={[
          ev({ type: 'text', turn: 'm1', text: 'Verified in the browser.\nFRIDAY_STAGE_RESULT {"status":"done"}' }),
        ]}
      />,
    );

    expect(screen.getByText('Verified in the browser.')).toBeInTheDocument();
    expect(screen.queryByText(/FRIDAY_STAGE_RESULT/)).not.toBeInTheDocument();
  });

  it('puts the footer under everything the stage said', () => {
    render(
      <StageChat
        runId={5}
        stageId="implement"
        events={[ev({ type: 'text', turn: 'm1', text: 'done' })]}
        footer={<div>the gate card</div>}
      />,
    );

    const footer = screen.getByText('the gate card');
    const said = screen.getByText('done');
    expect(said.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says a stage with nothing in it yet has nothing in it yet', () => {
    render(<StageChat runId={5} stageId="verify" events={[ev({ type: 'text', turn: 'm1', text: 'hi' })]} />);

    expect(screen.getByText('Nothing yet')).toBeInTheDocument();
  });
});
