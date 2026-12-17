import { describe, expect, it } from 'vitest';
import type { EvidenceSet } from '../../../api';
import { waitingOnPlanGate } from '../thread/fixtures';
import { tabBadge } from './badges';

const set = (id: number, video: number | null) => ({ id, video_attachment_id: video }) as EvidenceSet;

describe('the evidence tab badge', () => {
  it('counts every recorded flow on a code task', () => {
    const data = { ...waitingOnPlanGate(), evidence_sets: [set(1, null), set(2, 9)], attachments: [] };
    expect(tabBadge(data, 'evidence')?.count).toBe(2);
  });

  it('counts only cuts on a video task, and nothing before one exists', () => {
    const data = { ...waitingOnPlanGate({ target: 'video' }), evidence_sets: [set(1, null)], attachments: [] };
    expect(tabBadge(data, 'evidence')).toBeNull();
    const withCuts = { ...data, evidence_sets: [set(1, null), set(2, 9), set(3, 10)] };
    expect(tabBadge(withCuts, 'evidence')).toEqual({ count: 2, title: '2 cuts' });
  });
});
