import { afterEach, test, expect, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CategoryPicker } from './CategoryPicker';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('renders all ten categories by default as real, keyboard-accessible buttons', () => {
  render(<CategoryPicker value={[]} onChange={() => {}} aria-label="Categories" />);
  const group = screen.getByRole('group', { name: 'Categories' });
  const buttons = group.querySelectorAll('button');
  expect(buttons).toHaveLength(10);
  for (const b of buttons) expect(b).toHaveAttribute('aria-pressed', 'false');
});

test('a subset of categories renders only those', () => {
  render(<CategoryPicker value={[]} onChange={() => {}} categories={['git', 'testing']} aria-label="Categories" />);
  expect(screen.getByRole('button', { name: /^git/ })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /^testing/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^ui/ })).not.toBeInTheDocument();
});

test('clicking a chip adds it, clicking again removes it', async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  const { rerender } = render(
    <CategoryPicker value={[]} onChange={onChange} categories={['git', 'ui']} aria-label="Categories" />,
  );
  await user.click(screen.getByRole('button', { name: /^git/ }));
  expect(onChange).toHaveBeenCalledWith(['git']);

  rerender(<CategoryPicker value={['git']} onChange={onChange} categories={['git', 'ui']} aria-label="Categories" />);
  expect(screen.getByRole('button', { name: /^git/ })).toHaveAttribute('aria-pressed', 'true');
  await user.click(screen.getByRole('button', { name: /^git/ }));
  expect(onChange).toHaveBeenLastCalledWith([]);
});

test('shows a count on each chip when given, and hides zero-count ones only when hideEmpty is set', () => {
  const { rerender } = render(
    <CategoryPicker
      value={[]}
      onChange={() => {}}
      categories={['git', 'ui']}
      counts={{ git: 4, ui: 0 }}
      aria-label="Categories"
    />,
  );
  expect(screen.getByRole('button', { name: /^git/ })).toHaveTextContent('4');
  expect(screen.getByRole('button', { name: /^ui/ })).toBeInTheDocument();

  rerender(
    <CategoryPicker
      value={[]}
      onChange={() => {}}
      categories={['git', 'ui']}
      counts={{ git: 4, ui: 0 }}
      hideEmpty
      aria-label="Categories"
    />,
  );
  expect(screen.getByRole('button', { name: /^git/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^ui/ })).not.toBeInTheDocument();
});

test('placeholder categories look selected-but-dimmed while value is empty, and stop once a real choice is made', () => {
  const { rerender } = render(
    <CategoryPicker
      value={[]}
      onChange={() => {}}
      categories={['git', 'ui']}
      placeholder={['git']}
      aria-label="Categories"
    />,
  );
  const gitBtn = screen.getByRole('button', { name: /^git/ });
  expect(gitBtn).toHaveAttribute('aria-pressed', 'false');
  expect(gitBtn.className).toMatch(/accent/);

  rerender(
    <CategoryPicker
      value={['ui']}
      onChange={() => {}}
      categories={['git', 'ui']}
      placeholder={['git']}
      aria-label="Categories"
    />,
  );
  expect(screen.getByRole('button', { name: /^git/ }).className).not.toMatch(/accent\/40/);
});

test('each chip title shows the category meaning', () => {
  render(<CategoryPicker value={[]} onChange={() => {}} categories={['git']} aria-label="Categories" />);
  expect(screen.getByRole('button', { name: /^git/ })).toHaveAttribute('title', expect.stringContaining('branches'));
});
