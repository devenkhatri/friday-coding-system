import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ProposedBadge } from './ProposedBadge';

// The toolbar's "N proposed" count (docs/autopilot-plan.md, Chunk E2).

describe('ProposedBadge', () => {
  it('says how many proposed tasks wait for a person', () => {
    render(<ProposedBadge count={3} />);
    expect(screen.getByText(/3 proposed/)).toBeInTheDocument();
  });

  it.each([[0], [undefined]])('renders nothing for %s', count => {
    const { container } = render(<ProposedBadge count={count} />);
    expect(container).toBeEmptyDOMElement();
  });
});
