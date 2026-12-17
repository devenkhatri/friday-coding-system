import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Memories } from './Memories';
import { api, type AssistantMemory } from '../../api';

function mem(over: Partial<AssistantMemory> = {}): AssistantMemory {
  return {
    id: 1,
    user_id: 1,
    kind: 'fact',
    text: 'The invoices live in the Finance folder',
    keywords: [],
    importance: 0.8,
    confidence: 0.9,
    times_used: 0,
    source: 'human',
    source_id: null,
    status: 'active',
    last_used_at: null,
    created_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-09-01T00:00:00.000Z',
    ...over,
  };
}

const renderMemories = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Memories />
    </QueryClientProvider>,
  );

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('shows the empty sentence when nothing is remembered', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ memories: [] });
  renderMemories();
  expect(await screen.findByText('Friday has not remembered anything yet.')).toBeInTheDocument();
});

test('lists active memories with their kind, and hides retired ones until asked', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({
    memories: [
      mem({ id: 1, kind: 'preference', text: 'Prefers short answers' }),
      mem({ id: 2, text: 'Old fact', status: 'retired' }),
    ],
  });
  const user = userEvent.setup();
  renderMemories();
  expect(await screen.findByText('Prefers short answers')).toBeInTheDocument();
  expect(screen.getByText('preference')).toBeInTheDocument();
  expect(screen.queryByText('Old fact')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Show retired' }));
  expect(screen.getByText('Old fact')).toBeInTheDocument();
});

test('Forget removes the row and calls DELETE', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ memories: [mem({ id: 7 })] });
  const del = vi.spyOn(api, 'del').mockResolvedValue({ memory: mem({ id: 7, status: 'retired' }) });
  const user = userEvent.setup();
  renderMemories();
  await user.click(await screen.findByRole('button', { name: /^Forget/ }));
  expect(del).toHaveBeenCalledWith('/api/assistant/memories/7');
  await waitFor(() => expect(screen.queryByText('The invoices live in the Finance folder')).not.toBeInTheDocument());
});

test('a failed Forget rolls the row back and shows a toast', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ memories: [mem({ id: 7 })] });
  vi.spyOn(api, 'del').mockRejectedValue(new Error('nope'));
  const toastSpy = vi.spyOn(toast, 'error').mockImplementation(() => 1);
  const user = userEvent.setup();
  renderMemories();
  await user.click(await screen.findByRole('button', { name: /^Forget/ }));
  await waitFor(() => expect(toastSpy).toHaveBeenCalledWith('nope', expect.anything()));
  expect(screen.getByText('The invoices live in the Finance folder')).toBeInTheDocument();
});

test('Add posts what was typed and clears the input', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ memories: [] });
  const post = vi.spyOn(api, 'post').mockResolvedValue({ memory: mem() });
  const user = userEvent.setup();
  renderMemories();
  const input = await screen.findByRole('textbox', { name: 'Remember something' });
  expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
  await user.type(input, 'My accountant is Priya');
  await user.click(screen.getByRole('button', { name: 'Add' }));
  expect(post).toHaveBeenCalledWith('/api/assistant/memories', { text: 'My accountant is Priya' });
  await waitFor(() => expect(input).toHaveValue(''));
});
