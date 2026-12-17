import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TaskDetail } from '../../../../api';
import { makeProjectDetail, notStarted } from '../../thread/fixtures';
import { makeAttachment, makeTask, makeUpdate } from '../../thread/fixtureRows';
import type { TabProps } from '../types';
import { SpecTab } from './SpecTab';

// The Spec tab: the ask rendered as Markdown with a Preview/Raw toggle and Edit
// in place, attachments, the version badge and History, the updates added
// since, then Subtasks and Ticket order (docs/task-tabs-plan.md, "Spec tab").
// The spec/edit/history behaviour is the same as thread/AskCard.tsx - this only
// checks the tab wires it up, not every case AskCard.test.tsx already covers.

function renderTab(detail: TaskDetail, overrides: Partial<TabProps> = {}) {
  const patch = vi.fn<(body: Record<string, unknown>) => Promise<void>>().mockResolvedValue(undefined);
  const onOpenTask = vi.fn();
  const onNewSubtask = vi.fn();
  const props: TabProps = {
    data: detail,
    project: makeProjectDetail(),
    patch,
    start: vi.fn().mockResolvedValue(undefined),
    starting: false,
    finish: vi.fn().mockResolvedValue(undefined),
    onOpenTask,
    onNewSubtask,
    onFollowUp: vi.fn(),
    depsByTask: {},
    goTo: vi.fn(),
    anchor: null,
    ...overrides,
  };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SpecTab {...props} />
    </QueryClientProvider>,
  );
  return { patch, onOpenTask, onNewSubtask };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the Spec tab', () => {
  const MD = '# Ship it\n\n- step one\n- step two';

  it('renders the spec as Markdown', () => {
    renderTab(notStarted({ task: makeTask({ description: MD }) }));
    expect(screen.getByRole('heading', { name: 'Ship it' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('toggles to Raw and shows the source text', async () => {
    const user = userEvent.setup();
    renderTab(notStarted({ task: makeTask({ description: MD }) }));

    expect(screen.queryByRole('heading', { name: 'Ship it' })).toBeInTheDocument();
    // The toggle's label is capitalized only by CSS - its accessible name (and
    // DOM text) stays lowercase, same as ui.tsx's ViewModeToggle renders it.
    await user.click(screen.getByRole('button', { name: 'raw' }));
    // Raw mode is a <pre>, not Markdown, so the heading is gone and the source
    // text (including its "# " marker) is on the page instead.
    expect(screen.queryByRole('heading', { name: 'Ship it' })).not.toBeInTheDocument();
    expect(screen.getByText(/# Ship it/)).toBeInTheDocument();
  });

  it('swaps the spec for an editor and saves it through patch', async () => {
    const user = userEvent.setup();
    const { patch } = renderTab(notStarted({ task: makeTask({ description: 'the spec' }) }));

    await user.click(screen.getByRole('button', { name: /Edit/ }));
    const box = screen.getByRole('textbox', { name: 'What you asked for' });
    await user.clear(box);
    await user.type(box, 'a better spec');
    await user.click(screen.getByRole('button', { name: 'Save spec' }));

    expect(patch).toHaveBeenCalledWith({ description: 'a better spec' });
  });

  it('shows attachments as thumbnails, never a run’s evidence', () => {
    renderTab(
      notStarted({
        attachments: [
          makeAttachment({ id: 1, filename: 'bug-report.png' }),
          makeAttachment({ id: 2, kind: 'evidence', filename: 'step-01.png', run_id: 100 }),
        ],
      }),
    );
    expect(screen.getByAltText('bug-report.png')).toBeInTheDocument();
    expect(screen.queryByAltText('step-01.png')).not.toBeInTheDocument();
  });

  it('opens History when the spec has more than one version', async () => {
    const user = userEvent.setup();
    renderTab(notStarted({ task: makeTask({ spec_version: 2 }) }));

    expect(screen.getByText('v2')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /History/ }));
    expect(screen.getByText('Spec history')).toBeInTheDocument();
  });

  it('has no History button while the spec has only ever had one version', () => {
    renderTab(notStarted({ task: makeTask({ spec_version: 1 }) }));
    expect(screen.queryByRole('button', { name: /History/ })).not.toBeInTheDocument();
    expect(screen.queryByText('v1')).not.toBeInTheDocument();
  });

  it('lists updates added since the spec was written, with author and time', () => {
    renderTab(
      notStarted({
        updates: [makeUpdate({ id: 1, body: 'also handle the offline case', user_name: 'Ana', source: 'manual' })],
      }),
    );
    expect(screen.getByText('also handle the offline case')).toBeInTheDocument();
    expect(screen.getByText('Ana')).toBeInTheDocument();
    expect(screen.getByText('added')).toBeInTheDocument();
  });

  it('shows nothing under Updates when there are none', () => {
    renderTab(notStarted());
    expect(screen.queryByText('Updates')).not.toBeInTheDocument();
  });

  it('always shows the New subtask button, even with no subtasks yet', () => {
    renderTab(notStarted());
    expect(screen.getByRole('button', { name: /New subtask/ })).toBeInTheDocument();
  });

  it('calls onNewSubtask when New subtask is clicked', async () => {
    const user = userEvent.setup();
    const { onNewSubtask } = renderTab(notStarted());
    await user.click(screen.getByRole('button', { name: /New subtask/ }));
    expect(onNewSubtask).toHaveBeenCalledTimes(1);
  });

  it('opens a subtask through onOpenTask, and shows its waits-for chip', async () => {
    const user = userEvent.setup();
    // The "waits for" chip only shows for a blocker that is itself one of this
    // task's own subtasks - the same sibling-only filter DetailsSheet.tsx used -
    // so the blocker has to be a subtask too, not just any task in depsByTask.
    const subtask = makeTask({ id: 5, task_number: 5, title: 'Add the export button', status: 'backlog' });
    const blocker = makeTask({ id: 6, task_number: 6, title: 'Build the CSV formatter', status: 'running' });
    const { onOpenTask } = renderTab(notStarted({ subtasks: [subtask, blocker] }), {
      depsByTask: { 5: [{ id: 6, task_number: 6, title: blocker.title, status: 'running' }] },
    });

    expect(screen.getByText('Add the export button')).toBeInTheDocument();
    expect(screen.getByTitle('Waits for Build the CSV formatter')).toBeInTheDocument();
    await user.click(screen.getByText('Add the export button'));
    expect(onOpenTask).toHaveBeenCalledWith(5);
  });

  it('shows no Ticket order section when there are no blockers or blocking tasks', () => {
    renderTab(notStarted());
    expect(screen.queryByText('Ticket order')).not.toBeInTheDocument();
  });

  it('lists a blocker under Ticket order and opens it through onOpenTask', async () => {
    const user = userEvent.setup();
    const { onOpenTask } = renderTab(
      notStarted({ blockers: [{ id: 9, task_number: 9, title: 'Ship the API first', status: 'running' }] }),
    );
    expect(screen.getByText('Ticket order')).toBeInTheDocument();
    expect(screen.getByText('Ship the API first')).toBeInTheDocument();
    await user.click(screen.getByText('Ship the API first'));
    expect(onOpenTask).toHaveBeenCalledWith(9);
  });
});
