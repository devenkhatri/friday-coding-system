import type { EvidenceSet } from '../api';

// True when the set is a recording with scene start times, the shape the Video
// workflow's Produce stage writes; a plain screenshot flow stays on the
// smaller, older layout.
export const isCut = (set: EvidenceSet): boolean =>
  set.video_attachment_id != null && set.steps.some(s => s.at != null);
