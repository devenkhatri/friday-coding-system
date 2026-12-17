import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NeedYouBadge, NeedYouLine } from './NeedYou';

// docs/autopilot-plan.md, Chunk G2: the toolbar's "N need you" (a filter) and the
// one line a parked card carries.

describe('NeedYouBadge', () => {
  it('counts what needs a person and toggles the filter when pressed', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<NeedYouBadge count={3} active={false} onToggle={onToggle} />);
    const button = screen.getByRole('button', { name: /3 need you/ });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    await user.click(button);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('reads singular for one, and shows it pressed while the filter is on', () => {
    render(<NeedYouBadge count={1} active onToggle={() => {}} />);
    expect(screen.getByRole('button', { name: /1 needs you/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it.each([[0], [undefined]])('renders nothing for %s', count => {
    const { container } = render(<NeedYouBadge count={count} active={false} onToggle={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('NeedYouLine', () => {
  it('says why in one line', () => {
    render(<NeedYouLine item={{ kind: 'decision', why: 'Parked: two readings of the ticket.' }} />);
    expect(screen.getByRole('note')).toHaveTextContent('Parked: two readings of the ticket.');
  });

  it('renders nothing for a task nobody is waiting on', () => {
    const { container } = render(<NeedYouLine item={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});
