import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TaskDetail } from '../../../../api';
import { makeRun, makeStage, makeTask } from '../../thread/fixtureRows';
import { makeProjectDetail } from '../../thread/fixtures/project';
import { emptyDetail } from '../../thread/fixtures/shared';
import { notStarted, severalRuns } from '../../thread/fixtures';
import { MapTab } from './MapTab';

// The Map tab: a run drawn as the run, its stages and each stage's check rounds,
// with a click on any of them opening that stage's record underneath. The
// fixtures are the thread's own, as the Runs tab's tests use.

// A finished run of three stages: Plan, an Implement checked over two rounds,
// and a Test that never started.
function checkedRun(): TaskDetail {
  const run = makeRun({
    status: 'failed',
    stage_index: 1,
    cost_usd: 1.5,
    started_at: '2026-09-01T09:00:00.000Z',
    finished_at: '2026-09-01T09:12:00.000Z',
    stages: [
      makeStage({
        id: 'plan',
        title: 'Plan',
        status: 'done',
        summary: 'Planned the export.',
        started_at: '2026-09-01T09:00:00.000Z',
        finished_at: '2026-09-01T09:02:00.000Z',
      }),
      makeStage({
        id: 'implement',
        title: 'Implement',
        status: 'failed',
        summary: 'Added the button.',
        model: 'opus',
        attempts: 2,
        rounds: [
          {
            round: 1,
            kind: 'judge',
            verdict: 'fail',
            summary: 'The CSV lacks a header row.',
            started_at: '2026-09-01T09:03:00.000Z',
            finished_at: '2026-09-01T09:04:00.000Z',
          },
          {
            round: 2,
            kind: 'command',
            verdict: 'pass',
            summary: 'Tests pass.',
            started_at: '2026-09-01T09:05:00.000Z',
            finished_at: '2026-09-01T09:05:30.000Z',
          },
        ],
        started_at: '2026-09-01T09:02:00.000Z',
        finished_at: '2026-09-01T09:12:00.000Z',
      }),
      makeStage({ id: 'test', title: 'Test' }),
    ],
  });
  return emptyDetail({ task: makeTask({ status: 'ready' }), runs: [run], activeRun: null });
}

function renderTab(detail: TaskDetail) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, status: 200, json: async () => [] }) as unknown as Response),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MapTab
        data={detail}
        project={makeProjectDetail()}
        patch={vi.fn().mockResolvedValue(undefined)}
        start={vi.fn().mockResolvedValue(undefined)}
        starting={false}
        finish={vi.fn().mockResolvedValue(undefined)}
        onOpenTask={vi.fn()}
        onNewSubtask={vi.fn()}
        onFollowUp={vi.fn()}
        goTo={vi.fn()}
        anchor={null}
      />
    </QueryClientProvider>,
  );
}

const map = () => within(screen.getByRole('group', { name: /^Map of run/ }));
const node = (name: RegExp) => map().getByRole('button', { name });
const detail = () => screen.getByText('Stage').closest('section') as HTMLElement;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MapTab', () => {
  it('says there is nothing to draw before the first run', () => {
    renderTab(notStarted());
    expect(screen.getByText(/No runs yet/)).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: /^Map of run/ })).not.toBeInTheDocument();
  });

  it('draws the run, every stage in order, and each check round, with status and duration', () => {
    renderTab(checkedRun());

    // The run names the whole and is not a button.
    expect(map().getByText('Run 1 · Feature')).toBeInTheDocument();
    expect(map().getByText('failed · 12m · $1.50')).toBeInTheDocument();
    expect(map().queryByRole('button', { name: /Run 1/ })).not.toBeInTheDocument();

    const stages = map()
      .getAllByRole('button')
      .map(b => b.textContent);
    expect(stages).toEqual([
      '1Plandone · 2m · sonnet',
      '2Implementfailed · 10m · opus',
      'Round 1 · judgefail · 1m · The CSV lacks a header row.',
      'Round 2 · commandpass · 30s · Tests pass.',
      '3Testnot started · sonnet',
    ]);
  });

  it('opens on the stage the run got to, with its record underneath', () => {
    renderTab(checkedRun());

    expect(node(/^2Implement/)).toHaveAttribute('aria-pressed', 'true');
    expect(within(detail()).getByText('Added the button.')).toBeInTheDocument();
    expect(within(detail()).getByText('2 attempts')).toBeInTheDocument();
  });

  it('a click on a stage opens that stage, and a click on a round opens the stage it checked', async () => {
    const user = userEvent.setup();
    renderTab(checkedRun());

    await user.click(node(/^1Plan/));
    expect(node(/^1Plan/)).toHaveAttribute('aria-pressed', 'true');
    expect(within(detail()).getByText('Planned the export.')).toBeInTheDocument();
    expect(within(detail()).queryByText('Added the button.')).not.toBeInTheDocument();

    await user.click(node(/^Round 1/));
    expect(node(/^Round 1/)).toHaveAttribute('aria-pressed', 'true');
    expect(within(detail()).getByText('Added the button.')).toBeInTheDocument();
  });

  it('draws the run a person picks when the task has several', async () => {
    const user = userEvent.setup();
    renderTab(severalRuns());

    // The newest run first, as the Runs tab opens on.
    expect(screen.getByRole('group', { name: 'Map of run 3' })).toBeInTheDocument();
    expect(within(detail()).getByText('Fixed the underlying bug and added the export.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^Run 1/ }));

    expect(screen.getByRole('group', { name: 'Map of run 1' })).toBeInTheDocument();
    expect(within(detail()).getByText('Ran out of retries.')).toBeInTheDocument();
  });
});
