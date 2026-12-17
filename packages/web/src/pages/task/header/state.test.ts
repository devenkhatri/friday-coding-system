import { describe, expect, it } from 'vitest';
import { gateNoun, headerState, isReviewLabel } from './state';
import { waitingOnPlanGate } from '../thread/fixtures';

describe('gate wording comes from the stage', () => {
  it('a code task reads the plan', () => {
    const s = headerState(waitingOnPlanGate());
    expect(s.line).toBe('Friday needs your go-ahead on the plan');
    expect(s.answerLabel).toBe('Review the plan');
  });

  it('a video Storyboard gate reads the storyboard and a Produce gate the cut', () => {
    const detail = waitingOnPlanGate({ target: 'video' });
    detail.activeRun!.stages[0].title = 'Storyboard';
    const storyboard = headerState(detail);
    expect(storyboard.line).toBe('Friday needs your go-ahead on the storyboard');
    expect(storyboard.answerLabel).toBe('Review the storyboard');

    detail.activeRun!.stages[0].id = 'produce';
    detail.activeRun!.stages[0].title = 'Produce';
    detail.questions[0].stage_id = 'produce';
    const cut = headerState(detail);
    expect(cut.line).toBe('Friday needs your go-ahead on the cut');
    expect(cut.answerLabel).toBe('Review the cut');
  });

  it('names the noun per stage', () => {
    expect(gateNoun('code', 'produce', 'Produce')).toBe('plan');
    expect(gateNoun('video', 'plan', 'Storyboard')).toBe('storyboard');
    expect(gateNoun('video', 'produce', 'Produce')).toBe('cut');
  });

  it('treats every review label as a review', () => {
    expect(isReviewLabel('Review the cut')).toBe(true);
    expect(isReviewLabel('Answer')).toBe(false);
    expect(isReviewLabel(null)).toBe(false);
  });
});
