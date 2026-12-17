import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ComparedStep, EvidenceComparison, EvidenceSet } from '../api';
import { makeEvidenceSet } from '../pages/task/thread/fixtureRows';
import { Storyboard } from './Storyboard';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const step = (name: string, audio?: string) => ({
  name,
  at: 0,
  status: 'passed' as const,
  error: null,
  attachment_id: null,
  ...(audio ? { audio_hash: audio } : {}),
});

const before: EvidenceSet = makeEvidenceSet({ id: 1, video_attachment_id: 50, steps: [step('01 A'), step('02 B')] });
const after: EvidenceSet = makeEvidenceSet({ id: 2, video_attachment_id: 51, steps: [step('01 A'), step('02 B')] });

const row = (name: string, changed: boolean, audio: boolean | undefined): ComparedStep => ({
  name,
  before: step(name),
  after: step(name),
  changed,
  diff: changed ? 0.12 : 0,
  ...(audio === undefined ? {} : { audio_changed: audio }),
});

async function compareWith(rows: ComparedStep[], audio?: boolean | null) {
  const body: EvidenceComparison = {
    before,
    after,
    steps: rows,
    ...(audio === undefined ? {} : { audio_changed: audio }),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, status: 200, json: async () => body }) as Response),
  );
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Storyboard set={after} attachments={[]} earlier={[before]} />
    </QueryClientProvider>,
  );
  await user.click(screen.getByRole('button', { name: /Compare/ }));
  return screen.findByTestId('compare-summary');
}

describe('Compare on a cut', () => {
  it('reads an audio-only change as audio changed with the pictures untouched', async () => {
    const summary = await compareWith([row('01 A', false, true), row('02 B', false, true)], true);
    expect(summary).toHaveTextContent('Audio changed in all 2 scenes; pictures unchanged');
    expect(screen.getByTestId('compare-track')).toHaveTextContent('Whole-cut audio: changed');
    const list = screen.getByRole('list', { name: '' });
    expect(within(list).getAllByText('audio changed')).toHaveLength(2);
    expect(within(list).getAllByText('picture same')).toHaveLength(2);
  });

  it('reads a picture-only change as such', async () => {
    const summary = await compareWith([row('01 A', true, false), row('02 B', false, false)], false);
    expect(summary).toHaveTextContent('Audio unchanged; pictures changed in 1 of 2 scenes');
    expect(screen.getByTestId('compare-track')).toHaveTextContent('Whole-cut audio: unchanged');
    expect(screen.getByText('picture changed · 12%')).toBeInTheDocument();
    expect(screen.getAllByText('audio same')).toHaveLength(2);
  });

  it('reads both changing per scene', async () => {
    const summary = await compareWith([row('01 A', true, true), row('02 B', false, false)], true);
    expect(summary).toHaveTextContent('Audio changed in 1 of 2 scenes; pictures changed in 1 of 2 scenes');
    expect(screen.getAllByText('audio changed')).toHaveLength(1);
  });

  it('shows a legacy set with no audio fields exactly as before', async () => {
    const summary = await compareWith([row('01 A', true, undefined), row('02 B', false, undefined)]);
    expect(summary).toHaveTextContent('1 of 2 steps changed');
    expect(screen.queryByTestId('compare-track')).not.toBeInTheDocument();
    expect(screen.queryByText(/audio/i)).not.toBeInTheDocument();
    expect(screen.getByText('changed · 12%')).toBeInTheDocument();
    expect(screen.getByText('same')).toBeInTheDocument();
  });
});
