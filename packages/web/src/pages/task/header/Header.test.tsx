import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { makeProjectDetail, notStarted } from '../thread/fixtures';
import { makeTask } from '../thread/fixtureRows';
import { DeleteTask } from '../rail/fields';
import { Header } from './Header';
import { deleteBlockedReason } from './state';

function renderHeader(data = notStarted(), onDelete?: () => Promise<void>) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <Header
        data={data}
        project={makeProjectDetail()}
        patch={vi.fn().mockResolvedValue(undefined)}
        start={vi.fn().mockResolvedValue(undefined)}
        starting={false}
        finish={vi.fn().mockResolvedValue(undefined)}
        onClose={vi.fn()}
        onOpenTask={vi.fn()}
        onDelete={onDelete}
      />
    </QueryClientProvider>,
  );
}

const umbrella = (childStatus: string) =>
  notStarted({
    task: makeTask({ id: 1 }),
    subtasks: [makeTask({ id: 2, parent_id: 1, status: childStatus })],
  });

describe('deleteBlockedReason', () => {
  it('is null for a quiet task and a feature whose subtasks are idle', () => {
    expect(deleteBlockedReason(notStarted())).toBeNull();
    expect(deleteBlockedReason(umbrella('ready'))).toBeNull();
  });

  it('names the reason while the task or any subtask runs', () => {
    expect(deleteBlockedReason(notStarted({ task: makeTask({ status: 'running' }) }))).toMatch(/Stop the active run/);
    expect(deleteBlockedReason(umbrella('running'))).toMatch(/subtask is running/);
  });
});

describe('Header - status line', () => {
  it('keeps the status dot in one unit with its label so a narrow row cannot strand it', () => {
    renderHeader();
    const unit = screen.getByTestId('header-status');
    expect(unit.querySelector('span[style]')).not.toBeNull();
    expect(unit).toHaveTextContent(/\w/);
  });
});

describe('Header - title row', () => {
  it('gives the title a full row of its own at phone width, below the id and the actions', () => {
    renderHeader();
    const title = screen.getByRole('heading', { level: 2 });
    expect(title).toHaveClass('max-sm:order-last', 'max-sm:basis-full');
    expect(screen.getByTestId('header-top')).toHaveClass('flex-wrap', 'sm:flex-nowrap');
  });
});

describe('Header - deleting a feature', () => {
  it('offers Delete task in the menu while no subtask runs', async () => {
    const user = userEvent.setup();
    renderHeader(umbrella('ready'), vi.fn().mockResolvedValue(undefined));
    await user.click(screen.getByRole('button', { name: 'Task actions' }));
    expect(screen.getByRole('menuitem', { name: /Delete task/ })).toBeEnabled();
  });

  it('disables Delete task with the reason while a subtask runs', async () => {
    const user = userEvent.setup();
    renderHeader(umbrella('running'), vi.fn().mockResolvedValue(undefined));
    await user.click(screen.getByRole('button', { name: 'Task actions' }));
    expect(screen.getByRole('menuitem', { name: /Delete task/ })).toBeDisabled();
    expect(screen.getByText(/A subtask is running/)).toBeInTheDocument();
  });
});

describe('DeleteTask on the rail', () => {
  it('is disabled and explains why while blocked', () => {
    render(<DeleteTask onDelete={vi.fn()} blocked="A subtask is running. Stop it before deleting this feature." />);
    expect(screen.getByRole('button', { name: /Delete task/ })).toBeDisabled();
    expect(screen.getByText(/A subtask is running/)).toBeInTheDocument();
  });

  it('asks for confirmation when not blocked', async () => {
    const user = userEvent.setup();
    render(<DeleteTask onDelete={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /Delete task/ }));
    expect(screen.getByText(/This cannot be undone/)).toBeInTheDocument();
  });
});
