import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { RunEvent, TaskDetail } from '../../../api';
import { ThreadView } from './ThreadView';
import { buildThread } from './buildThread';
import { done, makeProjectDetail, notStarted, severalRuns, workingLive, workingLiveEvents } from './fixtures';
import { at, makeActivity, makeComment, makeRun, makeStage } from './fixtureRows';

// The thread itself: every card in the order it happened, each reachable by the
// one id the progress strip, the header's Answer and a ?at= deep link all point
// at, plus the three quietest cards - a system line, a note to the team, and
// Friday's answer to one addressed to it.

function stubFetch() {
  const calls: { url: string; init: Record<string, unknown> }[] = [];
  const mock = vi.fn(async (url: string, init: any = {}) => {
    calls.push({ url, init });
    const list = /\/(events|messages)$/.test(url);
    return { ok: true, status: 200, json: async () => (list ? [] : {}) } as Response;
  });
  vi.stubGlobal('fetch', mock);
  return calls;
}

function renderThread(detail: TaskDetail, events: RunEvent[] = []) {
  const items = buildThread(detail, events);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThreadView
        items={items}
        detail={detail}
        project={makeProjectDetail()}
        onOpenTask={vi.fn()}
        patch={vi.fn().mockResolvedValue(undefined)}
        finish={vi.fn().mockResolvedValue(undefined)}
        start={vi.fn().mockResolvedValue(undefined)}
        starting={false}
      />
    </QueryClientProvider>,
  );
  return items;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the thread', () => {
  it('gives every card it draws the id its key names, so anything can scroll to it', () => {
    stubFetch();
    const items = renderThread(done());

    const drawn = items.filter(i => i.kind !== 'run');
    expect(drawn.length).toBeGreaterThan(5);
    for (const item of drawn) {
      expect(document.getElementById(`thread-${item.key}`)).not.toBeNull();
    }
    // The keys the shell hard-codes: a step by run and stage, the review by run.
    expect(document.getElementById('thread-stage-100-implement')).not.toBeNull();
    expect(document.getElementById('thread-review-100')).not.toBeNull();
  });

  it('says nothing has happened yet on a task nobody has started', () => {
    stubFetch();
    renderThread(notStarted());

    expect(screen.getByText('Nothing has happened yet. Start working when the task is ready.')).toBeInTheDocument();
    expect(document.getElementById('thread-ask')).not.toBeNull();
  });

  it('draws no run line on a task with a single run: there is nothing to tell apart', () => {
    stubFetch();
    renderThread(workingLive(), workingLiveEvents());

    expect(screen.queryByText(/Run 1 of 1/)).not.toBeInTheDocument();
    expect(document.getElementById('thread-run-100')).toBeNull();
  });

  it('names each run, who started it and when, once a task has more than one', () => {
    stubFetch();
    renderThread(severalRuns());

    expect(screen.getByText(/Run 1 of 3 · Feature/)).toBeInTheDocument();
    expect(screen.getByText(/Run 3 of 3 · Feature/)).toBeInTheDocument();
  });

  it('names who pressed Start, read off the activity the lifecycle wrote alongside the run', () => {
    stubFetch();
    const detail = severalRuns();
    detail.activity = [
      ...detail.activity,
      makeActivity({
        id: 20,
        type: 'run_started',
        user_id: 2,
        user_name: 'Ana',
        created_at: at(800),
        data: { run_ids: [102], workflow: 'Feature' },
      }),
    ];
    renderThread(detail);

    expect(screen.getByText(/Run 3 of 3 · Feature · started by Ana/)).toBeInTheDocument();
    expect(screen.getByText(/Run 1 of 3 · Feature ·/)).not.toHaveTextContent('started by');
  });

  // Product tasks plan, Phase 2e: the run line also says which repository (or
  // the whole project) a run worked on, but only once there is more than one
  // to tell apart - naming it on a plain single-repository task would just be
  // runner vocabulary nobody asked for.
  it('adds no repository label when a task ran only on one repository', () => {
    stubFetch();
    renderThread(severalRuns());

    const line = screen.getByText(/Run 3 of 3 · Feature ·/);
    expect(line).not.toHaveTextContent('Whole project');
    expect(line).not.toHaveTextContent('reports');
  });

  it('names the whole project for a lead run, and the repository for one scoped to it', () => {
    stubFetch();
    const lead = makeRun({
      id: 100,
      run_number: 1,
      scope: 'project',
      repo_id: null,
      workspace: '/tmp/workspace',
      status: 'done',
      started_at: at(0),
      finished_at: at(100),
      stages: [makeStage({ id: 'scope', title: 'Scope', status: 'done', started_at: at(0), finished_at: at(100) })],
    });
    const repoRun = makeRun({
      id: 101,
      run_number: 2,
      scope: 'repo',
      repo_id: 1,
      status: 'done',
      started_at: at(100),
      finished_at: at(400),
      stages: [
        makeStage({ id: 'implement', title: 'Implement', status: 'done', started_at: at(100), finished_at: at(400) }),
      ],
    });
    renderThread(notStarted({ runs: [lead, repoRun] }));

    expect(screen.getByText(/Run 1 of 2 · Feature · Whole project/)).toBeInTheDocument();
    expect(screen.getByText(/Run 2 of 2 · Feature · reports/)).toBeInTheDocument();
  });

  it("keeps a run's branch, cost and context size under its Details", async () => {
    const user = userEvent.setup();
    stubFetch();
    renderThread(severalRuns());

    const line = document.getElementById('thread-run-100') as HTMLElement;
    expect(within(line).queryByText('friday/42')).not.toBeInTheDocument();
    await user.click(within(line).getByText('Details'));
    expect(within(line).getByText('friday/42')).toBeInTheDocument();
    expect(within(line).getByText('$0.400')).toBeInTheDocument();
    expect(within(line).getByText('4.0K chars of context')).toBeInTheDocument();
  });

  it('draws the audit trail as small grey lines, and only the ones no card already says', () => {
    stubFetch();
    renderThread(done());

    expect(screen.getByText(/reran from the "implement" step/)).toBeInTheDocument();
    expect(screen.getByText(/the plan was approved automatically/)).toBeInTheDocument();
    // The run and review cards already say these two.
    expect(screen.queryByText(/^started a run/)).not.toBeInTheDocument();
  });

  it("shows a team note as the person's own message, badged as what it is", () => {
    stubFetch();
    renderThread(done());

    const note = document.getElementById('thread-comment-4') as HTMLElement;
    expect(within(note).getByText('Nice, this was quick.')).toBeInTheDocument();
    expect(within(note).getByText('note to the team')).toBeInTheDocument();
  });

  it('badges a note addressed to Friday differently, and shows its answer as Friday', () => {
    stubFetch();
    renderThread(done());

    const asked = document.getElementById('thread-comment-5') as HTMLElement;
    expect(within(asked).getByText('asked Friday')).toBeInTheDocument();

    const reply = document.getElementById('thread-comment-6') as HTMLElement;
    expect(within(reply).getByText('Friday')).toBeInTheDocument();
    expect(within(reply).getByText(/the formatter still writes the header row/)).toBeInTheDocument();
  });

  it('shows Friday reading the task while a question to it is still unanswered', () => {
    stubFetch();
    const detail = done();
    // The @friday question, with nothing after it: the detached agent has not
    // written its answer back yet.
    detail.comments = detail.comments.filter(c => c.id !== 6);
    detail.activity = [];
    detail.comments = [makeComment({ id: 5, user_name: 'Grace', body: '@friday zero rows?', created_at: at(2000) })];
    renderThread(detail);

    expect(screen.getByText(/reading the task/)).toBeInTheDocument();
  });

  it('deletes a note it is allowed to delete, after a confirm', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderThread(done());

    const note = document.getElementById('thread-comment-4') as HTMLElement;
    await user.click(within(note).getByRole('button', { name: 'Delete comment' }));

    await waitFor(() => expect(calls.some(c => c.url === '/api/tasks/1/comments/4')).toBe(true));
    expect(calls.find(c => c.url === '/api/tasks/1/comments/4')?.init.method).toBe('DELETE');
  });

  it('leaves the note alone when the confirm is dismissed', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderThread(done());

    await user.click(
      within(document.getElementById('thread-comment-4') as HTMLElement).getByRole('button', {
        name: 'Delete comment',
      }),
    );
    expect(calls.some(c => c.url === '/api/tasks/1/comments/4')).toBe(false);
  });
});
