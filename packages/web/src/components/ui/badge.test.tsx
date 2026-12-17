import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Badge } from './badge';

describe('Badge', () => {
  it('tints a soft badge with a token color', () => {
    render(
      <Badge color="var(--yellow)" soft>
        needs answer
      </Badge>,
    );
    const style = screen.getByText('needs answer').getAttribute('style') ?? '';
    expect(style).toContain('color-mix(in srgb, var(--yellow) 13%, transparent)');
  });

  it('tints a soft badge with a hex color', () => {
    render(
      <Badge color="#6e8bff" soft>
        label
      </Badge>,
    );
    // jsdom normalises the hex to rgb() when it parses the declaration.
    const style = screen.getByText('label').getAttribute('style') ?? '';
    expect(style).toContain('color-mix(in srgb, rgb(110, 139, 255) 13%, transparent)');
  });

  it('outlines a badge in its colour when not soft', () => {
    render(<Badge color="var(--green)">remote</Badge>);
    const style = screen.getByText('remote').getAttribute('style') ?? '';
    expect(style).toContain('border-color: var(--green)');
    expect(style).not.toContain('background-color');
  });
});
