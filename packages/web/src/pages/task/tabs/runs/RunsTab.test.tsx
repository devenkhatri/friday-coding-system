import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TaskDetail } from '../../../../api';
import { makeRun, makeStage, makeTask } from '../../thread/fixtureRows';
import { makeProjectDetail } from '../../thread/fixtures/project';
import { emptyDetail } from '../../thread/fixtures/shared';
import { inReview, notStarted, severalRuns, twoRepos, workingLive } from '../../thread/fixtures';
import { RunsTab } from './RunsTab';

// The record of the work: which runs a task has had, and for the one a person
// picks, every stage with its model, its attempts, how long it took, the rounds
// it was checked over and the transcript underneath. The fixtures are the
// thread's own (task/thread/fixtures.ts), so this tab and the Chat tab are
// always read against the same task states.

// A run whose one stage was checked twice, took two attempts and was driven by a
// named model - everything the record has to say about a stage, in one fixture.
function withRounds(): TaskDetail {
  const run = makeRun({
    status: 'failed',
    finished_at: '2026-09-01T09:10:00.000Z',
    stages: [
      makeStage({
        id: 'implement',
        title: 'Implement',
        status: 'done',
        summary: 'Added the button.',
        model: 'opus',
        attempts: 2,
        rounds: [
          {
            round: 1,
            kind: 'judge',
            verdict: 'fail',
            summary: 'The CSV lacks a header row.',
            findings: [{ file: 'src/services/csv.ts', line: 12, issue: 'no header row', expected: 'a header row' }],
            started_at: '2026-09-01T09:01:00.000Z',
            finished_at: '2026-09-01T09:02:00.000Z',
          },
          {
            round: 2,
            kind: 'judge',
            verdict: 'pass',
            summary: 'Header row added.',
            started_at: '2026-09-01T09:03:00.000Z',
            finished_at: '2026-09-01T09:04:00.000Z',
          },
        ],
        started_at: '2026-09-01T09:00:00.000Z',
        finished_at: '2026-09-01T09:05:00.000Z',
      }),
    ],
  });
  return emptyDetail({ task: makeTask({ status: 'ready' }), runs: [run], activeRun: null });
}

// Everything the tab fetches: transcripts and message lists are arrays, the
// diff is an object, and every write returns an empty one.
function stubFetch() {
  const calls: { url: string; init: Record<string, unknown> }[] = [];
  const mock = vi.fn(async (url: string, init: Record<string, unknown> = {}) => {
    calls.push({ url, init });
    const list = /\/(events|messages)$/.test(url);
    const diff = /\/diff$/.test(url);
    return {
      ok: true,
      status: 200,
      json: async () => (list ? [] : diff ? { diff: '', stat: '', ahead: 0 } : {}),
    } as Response;
  });
  vi.stubGlobal('fetch', mock);
  return calls;
}

function renderTab(
  detail: TaskDetail,
  overrides: {
    anchor?: string | null;
    starting?: boolean;
    start?: () => Promise<void>;
    finish?: (action: 'approve' | 'reopen') => Promise<void>;
    project?: ReturnType<typeof makeProjectDetail>;
  } = {},
) {
  const start = overrides.start ?? vi.fn().mockResolvedValue(undefined);
  const finish = overrides.finish ?? vi.fn().mockResolvedValue(undefined);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunsTab
        data={detail}
        project={overrides.project ?? makeProjectDetail()}
        patch={vi.fn().mockResolvedValue(undefined)}
        start={start}
        starting={overrides.starting ?? false}
        finish={finish}
        onOpenTask={vi.fn()}
        onNewSubtask={vi.fn()}
        onFollowUp={vi.fn()}
        goTo={vi.fn()}
        anchor={overrides.anchor ?? null}
      />
    </QueryClientProvider>,
  );
  return { start, finish };
}

const runRows = () => screen.getAllByRole('button', { name: /^Run \d/ });
const stageRow = (title: string) => screen.getByText(title).closest('[data-anchor^="stage:"]') as HTMLElement;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a task that has never run', () => {
  it('offers the launch box and says the record is empty', async () => {
    const user = userEvent.setup();
    stubFetch();
    const { start } = renderTab(notStarted());

    expect(screen.getByText(/No runs yet/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Start run/ }));
    expect(start).toHaveBeenCalled();
  });

  it('holds the button while a start is already in flight', () => {
    stubFetch();
    renderTab(notStarted(), { starting: true });
    expect(screen.getByRole('button', { name: /Start run/ })).toBeDisabled();
  });

  // null on workflow_id means Dynamic now (services/dynamicWorkflow.ts on the
  // server), never "fall back to the project default" - and it always starts,
  // even in a project with zero workflows.
  it('offers Start run as Dynamic when the task has no workflow, even with no workflows in the project', () => {
    stubFetch();
    renderTab(notStarted({ task: makeTask({ workflow_id: null }) }), {
      project: makeProjectDetail({ workflows: [] }),
    });
    expect(screen.getByText('Dynamic (no workflow)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Start run/ })).toBeEnabled();
  });
});

describe('the run selector', () => {
  it('lists every run newest first and shows the stages of the one picked', async () => {
    const user = userEvent.setup();
    stubFetch();
    renderTab(severalRuns());

    const rows = runRows();
    expect(rows).toHaveLength(3);
    expect(rows.map(r => r.textContent?.slice(0, 5))).toEqual(['Run 3', 'Run 2', 'Run 1']);
    // The newest run is the one a person lands on.
    expect(rows[0]).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Fixed the underlying bug and added the export.')).toBeInTheDocument();

    await user.click(rows[2]);
    expect(screen.getByText('Ran out of retries.')).toBeInTheDocument();
    expect(screen.queryByText('Fixed the underlying bug and added the export.')).not.toBeInTheDocument();
  });

  it('shows what a run spent on media beside what the agent cost, and a free dry run as $0.00, but nothing when it made none', () => {
    stubFetch();
    const withMedia = makeRun({ id: 101, run_number: 1, status: 'done', cost_usd: 0.5, media_cost_usd: 3.456 });
    const free = makeRun({ id: 102, run_number: 2, status: 'done', cost_usd: 0.25, media_cost_usd: 0 });
    const without = makeRun({ id: 103, run_number: 3, status: 'done', cost_usd: 0.1, media_cost_usd: null });
    renderTab(emptyDetail({ task: makeTask({ status: 'review' }), runs: [withMedia, free, without], activeRun: null }));

    const [third, second, first] = runRows();
    expect(first).toHaveTextContent('$0.500');
    expect(first).toHaveTextContent('$3.46 media');
    expect(second).toHaveTextContent('$0.250');
    expect(second).toHaveTextContent('$0.00 media');
    expect(third).not.toHaveTextContent('media');
  });

  it('names the repository only when the task ran on more than one', () => {
    stubFetch();
    renderTab(severalRuns());
    expect(screen.queryByText('reports')).not.toBeInTheDocument();
  });

  it('names each repository when the task ran on two', () => {
    stubFetch();
    renderTab(twoRepos());

    const rows = runRows();
    expect(within(rows[0]).getByText('repo #2')).toBeInTheDocument();
    expect(within(rows[1]).getByText('reports')).toBeInTheDocument();
  });

  it('offers Run again once the last run has finished', async () => {
    const user = userEvent.setup();
    stubFetch();
    const { start } = renderTab(severalRuns({ task: makeTask({ status: 'done' }) }));

    await user.click(screen.getByRole('button', { name: /Run again/ }));
    expect(start).toHaveBeenCalled();
  });
});

describe('the stages of a run', () => {
  it('shows how long each one took', () => {
    stubFetch();
    renderTab(inReview());

    // A minute of planning, then nine of implementing, then five of verifying.
    expect(within(stageRow('Plan')).getByText('1m')).toBeInTheDocument();
    expect(within(stageRow('Implement')).getByText('9m')).toBeInTheDocument();
    expect(within(stageRow('Verify in browser')).getByText('5m')).toBeInTheDocument();
  });

  it('says which attempt a working stage is on, not that it has had none', () => {
    stubFetch();
    renderTab(workingLive());

    const row = stageRow('Implement');
    expect(within(row).getByText('attempt 1')).toBeInTheDocument();
    expect(within(row).queryByText('0 attempts')).not.toBeInTheDocument();
  });

  it('reads a stage left running on a stopped run as stopped, not working now', () => {
    stubFetch();
    const run = makeRun({
      status: 'canceled',
      finished_at: '2026-09-01T09:10:00.000Z',
      stages: [makeStage({ id: 'fix', title: 'Fix', status: 'running', attempts: 0 })],
    });
    renderTab(emptyDetail({ task: makeTask({ status: 'ready' }), runs: [run], activeRun: null }));

    const row = stageRow('Fix');
    expect(within(row).getByText('stopped')).toBeInTheDocument();
    expect(within(row).queryByText('working now')).not.toBeInTheDocument();
    expect(within(row).queryByText(/attempt 1/)).not.toBeInTheDocument();
  });

  it('shows the model, the attempts and the check rounds with what a rejection sent back', () => {
    stubFetch();
    renderTab(withRounds());

    expect(screen.getByText('round 1 · judge')).toBeInTheDocument();
    expect(screen.getByText('fail')).toBeInTheDocument();
    expect(screen.getByText(/no header row/)).toBeInTheDocument();
    expect(screen.getByText('opus')).toBeInTheDocument();
    expect(screen.getByText('2 attempts')).toBeInTheDocument();
  });

  it('reruns from a stage after a confirm that names everything coming with it', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderTab(withRounds());

    await user.click(screen.getByRole('button', { name: /Rerun from here/ }));

    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('Implement will run again.'));
    await waitFor(() => expect(calls.some(c => c.url === '/api/runs/100/rerun-from')).toBe(true));
    const rerun = calls.find(c => c.url === '/api/runs/100/rerun-from');
    expect(rerun?.init.method).toBe('POST');
    expect(JSON.parse(String(rerun?.init.body))).toEqual({ stage_index: 0 });
  });

  it('never offers a rerun on a run that is still going', () => {
    stubFetch();
    renderTab(workingLive());
    expect(screen.queryByRole('button', { name: /Rerun from here/ })).not.toBeInTheDocument();
  });

  it('keeps the transcript behind a disclosure and fetches it only once opened', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    renderTab(withRounds());

    expect(calls.some(c => c.url === '/api/runs/100/events')).toBe(false);
    await user.click(screen.getByText('Transcript'));
    await waitFor(() => expect(calls.some(c => c.url === '/api/runs/100/events')).toBe(true));
  });
});

describe('a task in review', () => {
  it('approves from the bottom of the tab', async () => {
    const user = userEvent.setup();
    stubFetch();
    const { finish } = renderTab(inReview());

    await user.click(screen.getByRole('button', { name: /Approve, mark done/ }));
    expect(finish).toHaveBeenCalledWith('approve');
  });

  it('sends the work back', async () => {
    const user = userEvent.setup();
    stubFetch();
    const { finish } = renderTab(inReview());

    await user.click(screen.getByRole('button', { name: /Send back/ }));
    expect(finish).toHaveBeenCalledWith('reopen');
  });
});

describe('a deep link from a Chat card', () => {
  it('selects the run it names', () => {
    stubFetch();
    renderTab(severalRuns(), { anchor: 'run:100' });

    expect(runRows()[2]).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Ran out of retries.')).toBeInTheDocument();
  });

  it('selects the run of a stage anchor, opens that stage and scrolls to it', async () => {
    const scrollIntoView = vi.fn();
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(scrollIntoView);
    stubFetch();
    renderTab(severalRuns(), { anchor: 'stage:101:0' });

    expect(runRows()[1]).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Same failure, different attempt.')).toBeInTheDocument();
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    // The stage the link points at opens its transcript, which is the thing the
    // link was followed to read.
    await waitFor(() => expect(screen.getByText('No activity yet.')).toBeInTheDocument());
  });
});
