import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Goals } from './Goals';
import { api, type AssistantGoal } from '../../api';

function goal(over: Partial<AssistantGoal> = {}): AssistantGoal {
  return {
    id: 1,
    user_id: 1,
    project_id: null,
    task_id: null,
    title: 'Ship invoices',
    status: 'active',
    priority: 1,
    deadline: '2026-11-01',
    next_action: 'write the migration',
    notes: '',
    created_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-09-01T00:00:00.000Z',
    finished_at: null,
    ...over,
  };
}

const renderGoals = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Goals />
    </QueryClientProvider>,
  );

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('lists open goals with priority, deadline and next action, and hides done ones until asked', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({
    goals: [goal(), goal({ id: 2, title: 'Old thing', status: 'done', priority: 3 })],
  });
  const user = userEvent.setup();
  renderGoals();
  expect(await screen.findByText('Ship invoices')).toBeInTheDocument();
  expect(screen.getByText('P1')).toBeInTheDocument();
  expect(screen.getByText('by 2026-11-01')).toBeInTheDocument();
  expect(screen.getByText('Next: write the migration')).toBeInTheDocument();
  expect(screen.queryByText('Old thing')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Show done' }));
  expect(screen.getByText('Old thing')).toBeInTheDocument();
});

test('Done patches the status and the goal leaves the open list', async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue({ goals: [goal({ id: 4 })] });
  const patch = vi.spyOn(api, 'patch').mockResolvedValue({ goal: goal({ id: 4, status: 'done' }) });
  const user = userEvent.setup();
  renderGoals();
  get.mockResolvedValue({ goals: [goal({ id: 4, status: 'done' })] });
  await user.click(await screen.findByRole('button', { name: 'Done: Ship invoices' }));
  expect(patch).toHaveBeenCalledWith('/api/assistant/goals/4', { status: 'done' });
  await waitFor(() => expect(screen.queryByText('Ship invoices')).not.toBeInTheDocument());
});

test('Pause then Resume patch the status', async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue({ goals: [goal({ id: 4 })] });
  const patch = vi.spyOn(api, 'patch').mockResolvedValue({ goal: goal({ id: 4 }) });
  const user = userEvent.setup();
  renderGoals();
  get.mockResolvedValue({ goals: [goal({ id: 4, status: 'paused' })] });
  await user.click(await screen.findByRole('button', { name: 'Pause Ship invoices' }));
  expect(patch).toHaveBeenCalledWith('/api/assistant/goals/4', { status: 'paused' });
  await user.click(await screen.findByRole('button', { name: 'Resume Ship invoices' }));
  expect(patch).toHaveBeenLastCalledWith('/api/assistant/goals/4', { status: 'active' });
});

test('clicking the next action edits it inline and saves on Enter', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ goals: [goal({ id: 4 })] });
  const patch = vi.spyOn(api, 'patch').mockResolvedValue({ goal: goal({ id: 4 }) });
  const user = userEvent.setup();
  renderGoals();
  await user.click(await screen.findByRole('button', { name: 'Edit next action for Ship invoices' }));
  const input = screen.getByRole('textbox', { name: 'Next action for Ship invoices' });
  await user.clear(input);
  await user.type(input, 'run it{Enter}');
  expect(patch).toHaveBeenCalledWith('/api/assistant/goals/4', { next_action: 'run it' });
});

test('a failed patch rolls back and shows a toast', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ goals: [goal({ id: 4 })] });
  vi.spyOn(api, 'patch').mockRejectedValue(new Error('nope'));
  const toastSpy = vi.spyOn(toast, 'error').mockImplementation(() => 1);
  const user = userEvent.setup();
  renderGoals();
  await user.click(await screen.findByRole('button', { name: 'Done: Ship invoices' }));
  await waitFor(() => expect(toastSpy).toHaveBeenCalledWith('nope', expect.anything()));
  expect(screen.getByText('Ship invoices')).toBeInTheDocument();
});

test('New goal posts the title and the chosen priority', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ goals: [] });
  const post = vi.spyOn(api, 'post').mockResolvedValue({ goal: goal() });
  const user = userEvent.setup();
  renderGoals();
  const input = await screen.findByRole('textbox', { name: 'New goal' });
  await user.type(input, 'Plan the launch');
  await user.click(screen.getByRole('combobox', { name: 'Priority' }));
  await user.click(await screen.findByRole('option', { name: 'P1 - urgent' }));
  await user.click(screen.getByRole('button', { name: 'Add' }));
  expect(post).toHaveBeenCalledWith('/api/assistant/goals', { title: 'Plan the launch', priority: 1 });
  await waitFor(() => expect(input).toHaveValue(''));
});

test('Escape discards the edit and never patches, even when blur follows', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ goals: [goal({ id: 4 })] });
  const patch = vi.spyOn(api, 'patch').mockResolvedValue({ goal: goal({ id: 4 }) });
  const user = userEvent.setup();
  renderGoals();
  await user.click(await screen.findByRole('button', { name: 'Edit next action for Ship invoices' }));
  await user.type(screen.getByRole('textbox', { name: 'Next action for Ship invoices' }), ' changed{Escape}');
  await user.click(document.body);
  expect(patch).not.toHaveBeenCalled();
  expect(screen.getByText('Next: write the migration')).toBeInTheDocument();
});

test('Enter patches exactly once even when blur follows', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ goals: [goal({ id: 4 })] });
  const patch = vi.spyOn(api, 'patch').mockResolvedValue({ goal: goal({ id: 4 }) });
  const user = userEvent.setup();
  renderGoals();
  await user.click(await screen.findByRole('button', { name: 'Edit next action for Ship invoices' }));
  const input = screen.getByRole('textbox', { name: 'Next action for Ship invoices' });
  await user.clear(input);
  await user.type(input, 'run it{Enter}');
  input.blur();
  await user.click(document.body);
  expect(patch).toHaveBeenCalledTimes(1);
});
