import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { notStarted, waitingOnPlanGate } from '../thread/fixtures';
import { TabBar } from './TabBar';
import { tabLabel } from './types';

describe('the tab bar', () => {
  it('reads Plan and Evidence on a code task', () => {
    render(<TabBar data={notStarted()} active="chat" onSelect={() => {}} />);
    expect(screen.getAllByRole('tab').map(t => t.textContent?.replace(/\d+$/, ''))).toEqual([
      'Chat',
      'Spec',
      'Plan',
      'Runs',
      'Map',
      'Evidence',
      'Activity',
    ]);
  });

  it('reads Storyboard for Plan and Cuts for Evidence on a video task, Map staying', () => {
    render(<TabBar data={notStarted({ target: 'video' })} active="chat" onSelect={() => {}} />);
    expect(screen.getAllByRole('tab').map(t => t.textContent?.replace(/\d+$/, ''))).toEqual([
      'Chat',
      'Spec',
      'Storyboard',
      'Runs',
      'Map',
      'Cuts',
      'Activity',
    ]);
  });

  // A Produce gate is a cut to watch, so the dot sits on Cuts; the storyboard
  // gate keeps it on Storyboard.
  it('puts the waiting-review dot on Storyboard at the storyboard gate and on Cuts at the Produce gate', () => {
    const atStoryboard = waitingOnPlanGate({ target: 'video' });
    const { unmount } = render(<TabBar data={atStoryboard} active="chat" onSelect={() => {}} />);
    expect(screen.getByLabelText('a storyboard is waiting for you')).toBeInTheDocument();
    expect(screen.queryByLabelText('a cut is waiting for you')).toBeNull();
    unmount();

    const atProduce = waitingOnPlanGate({ target: 'video' });
    atProduce.questions = atProduce.questions.map(q => ({ ...q, stage_id: 'produce' }));
    render(<TabBar data={atProduce} active="chat" onSelect={() => {}} />);
    expect(screen.getByLabelText('a cut is waiting for you')).toBeInTheDocument();
    expect(screen.queryByLabelText('a storyboard is waiting for you')).toBeNull();
  });

  it('tabLabel defaults to the code labels', () => {
    expect(tabLabel('plan')).toBe('Plan');
    expect(tabLabel('plan', 'video')).toBe('Storyboard');
  });
});
