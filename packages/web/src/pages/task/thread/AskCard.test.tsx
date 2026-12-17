import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TaskDetail } from '../../../api';
import { ThreadView } from './ThreadView';
import { buildThread } from './buildThread';
import { at, makeProjectDetail, notStarted } from './fixtures';
import { makeAttachment, makeRun, makeStage, makeTask, makeUpdate } from './fixtureRows';

// The ask card: the spec as the person's first message, editable in place, with
// what they attached and everything added since underneath. Ports what
// pages/OverviewTab.test.tsx covered for the Spec and Attached sections, which
// the thread now owns.

function renderThread(detail: TaskDetail) {
  const patch = vi.fn<(body: Record<string, unknown>) => Promise<void>>().mockResolvedValue(undefined);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThreadView
        items={buildThread(detail)}
        detail={detail}
        project={makeProjectDetail()}
        onOpenTask={vi.fn()}
        patch={patch}
        finish={vi.fn().mockResolvedValue(undefined)}
        start={vi.fn().mockResolvedValue(undefined)}
        starting={false}
      />
    </QueryClientProvider>,
  );
  return { patch };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the ask card', () => {
  const MD = '# Ship it\n\n- step one\n- step two';

  it("reads as the person's own message: their name, and the spec rendered as Markdown", () => {
    renderThread(notStarted({ task: makeTask({ description: MD, created_by: 2 }) }));

    expect(screen.getByText('Ana')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Ship it' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('shows the empty-spec hint when nothing was written', () => {
    renderThread(notStarted({ task: makeTask({ description: '' }) }));
    expect(screen.getByText(/Empty\. Agents build exactly what is written here/)).toBeInTheDocument();
  });

  it('swaps the spec for an editor and saves it through the task patch', async () => {
    const user = userEvent.setup();
    const { patch } = renderThread(notStarted({ task: makeTask({ description: 'the spec' }) }));

    await user.click(screen.getByRole('button', { name: /Edit/ }));
    const box = screen.getByRole('textbox', { name: 'What you asked for' });
    expect(box).toHaveValue('the spec');
    await user.clear(box);
    await user.type(box, 'a better spec');
    await user.click(screen.getByRole('button', { name: 'Save spec' }));

    expect(patch).toHaveBeenCalledWith({ description: 'a better spec' });
  });

  it('drops an edit on Cancel, leaving the spec as it was', async () => {
    const user = userEvent.setup();
    const { patch } = renderThread(notStarted({ task: makeTask({ description: 'the spec' }) }));

    await user.click(screen.getByRole('button', { name: /Edit/ }));
    await user.type(screen.getByRole('textbox', { name: 'What you asked for' }), ' plus more');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(patch).not.toHaveBeenCalled();
    expect(screen.getByText('the spec')).toBeInTheDocument();
  });

  it("shows the files that came with the ask, and never a run's evidence", () => {
    renderThread(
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

  it('lists what was added since as small lines with their author, time and source', () => {
    renderThread(
      notStarted({
        updates: [
          makeUpdate({ id: 1, body: 'also handle the offline case', user_name: 'Ana', source: 'manual' }),
          makeUpdate({ id: 2, body: 'from the run', source: 'intervention', created_at: at(10) }),
        ],
      }),
    );

    expect(screen.getByText('also handle the offline case')).toBeInTheDocument();
    expect(screen.getByText('added')).toBeInTheDocument();
    expect(screen.getByText('from the run')).toBeInTheDocument();
    expect(screen.getByText('during a run')).toBeInTheDocument();
    // Folding is bookkeeping between the updates and the spec, not something the
    // thread asks its reader to do.
    expect(screen.queryByRole('button', { name: 'Mark as folded' })).not.toBeInTheDocument();
  });

  it('leaves a follow-up out of the addenda: the quick change card already carries it', () => {
    renderThread(notStarted({ updates: [makeUpdate({ id: 3, body: 'make it blue', source: 'followup' })] }));
    expect(screen.queryByText('make it blue')).not.toBeInTheDocument();
  });

  it('has nothing under Details while the spec has only ever had one version', () => {
    renderThread(notStarted({ task: makeTask({ spec_version: 1 }) }));
    expect(screen.queryByText('Details')).not.toBeInTheDocument();
  });

  it('keeps the version badge and the history behind Details once there is a second version', async () => {
    const user = userEvent.setup();
    renderThread(notStarted({ task: makeTask({ spec_version: 2 }) }));

    expect(screen.queryByText('v2')).not.toBeInTheDocument();
    await user.click(screen.getByText('Details'));
    expect(screen.getByText('v2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /History/ })).toBeInTheDocument();
  });
});

// The spec of a real task runs two or three screens. While the task is nothing
// but its ask that is the page; once Friday has worked under it, the same wall
// of text sits between the reader and everything that has happened since.
describe('the ask card: a long spec once the task has started', () => {
  const LONG = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of a long specification.`).join('\n\n');
  const firstLine = () => screen.getByText('Line 1 of a long specification.');

  const startedTask = (description: string) =>
    notStarted({
      task: makeTask({ description, status: 'running' }),
      runs: [
        makeRun({
          status: 'running',
          stages: [makeStage({ id: 'implement', title: 'Implement', status: 'running', started_at: at(60) })],
        }),
      ],
    });

  it('clamps it behind "Show the whole ask", and clamps it again on Show less', async () => {
    const user = userEvent.setup();
    renderThread(startedTask(LONG));

    expect(firstLine().closest('.overflow-hidden')).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Show the whole ask' }));
    expect(firstLine().closest('.overflow-hidden')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Show less' }));
    expect(firstLine().closest('.overflow-hidden')).not.toBeNull();
  });

  it('leaves the whole spec on show while nobody has started the task', () => {
    renderThread(notStarted({ task: makeTask({ description: LONG }) }));

    expect(screen.queryByRole('button', { name: 'Show the whole ask' })).not.toBeInTheDocument();
    expect(firstLine().closest('.overflow-hidden')).toBeNull();
  });

  it('leaves a short ask alone: there is nothing worth hiding', () => {
    renderThread(startedTask('Add a CSV export next to Print.'));

    expect(screen.queryByRole('button', { name: 'Show the whole ask' })).not.toBeInTheDocument();
  });

  it('shows the whole thing while it is being edited', async () => {
    const user = userEvent.setup();
    renderThread(startedTask(LONG));

    await user.click(screen.getByRole('button', { name: /Edit/ }));

    expect(screen.getByRole('textbox', { name: 'What you asked for' })).toHaveValue(LONG);
    expect(screen.queryByRole('button', { name: 'Show the whole ask' })).not.toBeInTheDocument();
  });
});
