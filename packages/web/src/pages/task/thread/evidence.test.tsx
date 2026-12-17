import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { makeAttachment, makeEvidenceSet } from './fixtureRows';
import { emptyDetail } from './fixtures/shared';
import { EvidenceBlock } from './evidence';

afterEach(cleanup);

// Two cuts of one video come from the same run, stage and round, so the old
// "run 1 - produce - round 1" label named Before and After alike.
describe('EvidenceBlock on a video', () => {
  it('numbers the cuts so Compare can tell them apart', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }) as Response),
    );
    const cut = (id: number, video: number) =>
      makeEvidenceSet({ id, run_id: 100, stage_id: 'produce', round: 1, video_attachment_id: video });
    const sets = [cut(9, 91), cut(4, 41)];
    const detail = emptyDetail({
      target: 'video',
      evidence_sets: sets,
      attachments: [
        makeAttachment({ id: 41, kind: 'evidence', set_id: 4, media_type: 'video/mp4' }),
        makeAttachment({ id: 91, kind: 'evidence', set_id: 9, media_type: 'video/mp4' }),
      ],
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <EvidenceBlock detail={detail} sets={[sets[0]]} evidence={detail.attachments ?? []} />
      </QueryClientProvider>,
    );
    expect(screen.getAllByText(/cut 2/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/run \d+ . produce/)).toBeNull();
  });
});
