import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MarkdownView, ViewModeToggle } from './ui';

const MD = '# Title\n\n- one\n- two\n\n[link](https://example.com)\n\n```js\nconst a = 1;\n```\n';

describe('MarkdownView', () => {
  it('renders Markdown structure in preview mode', () => {
    const { container } = render(<MarkdownView text={MD} mode="preview" />);
    expect(screen.getByRole('heading', { level: 1, name: 'Title' })).toBeInTheDocument();
    expect(container.querySelectorAll('li')).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'link' })).toHaveAttribute('href', 'https://example.com');
    expect(container.querySelector('pre code')).toHaveTextContent('const a = 1;');
  });

  it('shows the unrendered source in raw mode', () => {
    const { container } = render(<MarkdownView text={MD} mode="raw" />);
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(container.querySelector('pre')).toHaveTextContent('# Title');
  });
});

describe('ViewModeToggle', () => {
  it('marks the active mode and reports changes', async () => {
    const onChange = vi.fn();
    render(<ViewModeToggle mode="preview" onChange={onChange} label="Spec view mode" />);

    const group = screen.getByRole('group', { name: 'Spec view mode' });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'preview' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'raw' })).toHaveAttribute('aria-pressed', 'false');

    await userEvent.click(screen.getByRole('button', { name: 'raw' }));
    expect(onChange).toHaveBeenCalledWith('raw');
  });
});
