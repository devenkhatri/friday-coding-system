import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AutopilotBadge } from './AutopilotBadge';

// docs/autopilot-plan.md, Chunk B: the badge says when Autopilot is driving and
// which level put it there, and is absent for a task nobody drives.
describe('AutopilotBadge', () => {
  it.each([
    ['task', 'set on this task'],
    ['feature', 'set on its feature'],
    ['project', 'set on the project'],
  ] as const)('names the %s level that drives it', (by, why) => {
    render(<AutopilotBadge driving by={by} />);
    expect(screen.getByText(`Autopilot · ${by}`).closest('span')).toHaveAttribute(
      'title',
      expect.stringContaining(why),
    );
  });

  it('renders nothing when nothing drives the task, or the answer is unknown', () => {
    const { container, rerender } = render(<AutopilotBadge driving={false} by={null} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<AutopilotBadge driving={undefined} by={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});
