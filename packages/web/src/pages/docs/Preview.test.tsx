import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DocPreview } from './DocPreview';
import { InlineField } from './InlineField';
import type { Doc } from '../../api';

// Two small views the brand kit leans on: a vector logo is shown large on a
// checkerboard, and the description field wraps instead of cutting off.

const logo = { title: 'Logo', media_type: 'image/svg+xml', filename: 'logo.svg' } as Doc;

afterEach(cleanup);

describe('DocPreview', () => {
  it('shows an SVG scaled to fill a checkerboard area rather than a small square', () => {
    render(<DocPreview doc={logo} fileUrl="/f/logo.svg" />);
    const area = screen.getByTestId('svg-preview');
    expect(area.style.backgroundColor).not.toBe('');
    const img = screen.getByRole('img', { name: 'Logo' });
    expect(img.className).toContain('w-full');
    expect(img.className).toContain('object-contain');
    expect(img.style.height).toBe('320px');
  });

  it('keeps a raster image at its own size with no checkerboard', () => {
    render(<DocPreview doc={{ ...logo, media_type: 'image/png', filename: 'a.png' }} fileUrl="/f/a.png" />);
    expect(screen.queryByTestId('svg-preview')).toBeNull();
    expect(screen.getByRole('img', { name: 'Logo' }).className).toContain('max-h-[70vh]');
  });
});

describe('InlineField', () => {
  it('is a wrapping textarea that commits on Enter without adding a line', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<InlineField value="" placeholder="What is this for?" ariaLabel="Description" onSave={onSave} />);
    const field = screen.getByRole('textbox', { name: 'Description' });
    expect(field.tagName).toBe('TEXTAREA');
    await userEvent.type(field, 'One line{Enter}');
    expect(onSave).toHaveBeenCalledWith('One line');
    expect((field as HTMLTextAreaElement).value).toBe('One line');
  });
});
