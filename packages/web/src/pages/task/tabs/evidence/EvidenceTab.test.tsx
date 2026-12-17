import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EvidenceTab } from './EvidenceTab';
import { anchors, type TabProps } from '../types';
import {
  api,
  type Attachment,
  type EvidenceSet,
  type ProjectDetail,
  type Run,
  type Task,
  type TaskDetail,
} from '../../../../api';

// Reuses the shape the pre-tabs EvidenceTab.test.tsx built its fixtures with
// (git 198f8f0^:packages/web/src/pages/EvidenceTab.test.tsx), extended with a
// second run so grouping and the disclosure have something to group.

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    effort_level: 'standard',
    autopilot: false,
    id: 1,
    project_id: 1,
    parent_id: null,
    title: 'Ship the thing',
    description: '',
    status: 'ready',
    priority: 'p2',
    assignee_id: null,
    workflow_id: null,
    repo_ids: [],
    due_date: null,
    position: 0,
    label_ids: [],
    created_at: '2026-08-28T00:00:00.000Z',
    updated_at: null,
    spec_version: 1,
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 1,
    run_number: 1,
    task_id: 1,
    project_id: 1,
    repo_id: 1,
    scope: 'repo',
    workspace: null,
    workflow_id: null,
    workflow_name: 'Feature',
    status: 'done',
    stage_index: 0,
    stages: [],
    branch: 'friday/x',
    worktree: '/tmp/x',
    base_branch: 'main',
    pr_url: null,
    cost_usd: 0,
    error: null,
    started_at: '2026-08-28T00:00:00.000Z',
    finished_at: '2026-08-28T00:10:00.000Z',
    input: null,
    context_chars: 0,
    ...overrides,
  };
}

function makeAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: 1,
    owner_kind: 'task',
    owner_id: 1,
    bucket: null,
    kind: 'evidence',
    sha256: 'abc',
    filename: 'shot.png',
    media_type: 'image/png',
    bytes: 100,
    title: 'Login after the fix',
    created_by: null,
    created_at: '2026-08-28T00:00:00.000Z',
    ...overrides,
  };
}

function makeSet(overrides: Partial<EvidenceSet> = {}): EvidenceSet {
  return {
    id: 7,
    task_id: 1,
    run_id: 1,
    stage_id: 'verify',
    round: 1,
    status: 'failed',
    flow: 'Profile dropdown opens from the dashboard',
    target: { kind: 'web', url: 'http://127.0.0.1:4611' },
    video_attachment_id: null,
    summary: null,
    started_at: null,
    finished_at: null,
    created_at: '2026-09-02T00:00:00.000Z',
    steps: [{ name: 'Open dashboard', at: 0, status: 'passed', error: null, attachment_id: null }],
    ...overrides,
  };
}

const project: ProjectDetail = {
  project: {
    id: 1,
    name: 'Reports',
    role: 'admin',
    auto_run: false,
    max_concurrent: 2,
    max_run_cost: 0,
    auto_approve_plans: false,
    path: '/tmp/reports',
    prefix: null,
    default_repo_id: 1,
    default_workflow_id: 1,
    github_account: null,
  },
  repos: [],
  labels: [],
  members: [],
  workflows: [],
  spend: 0,
};

function makeProps(data: Partial<TaskDetail>, propOverrides: Partial<TabProps> = {}): TabProps {
  const detail: TaskDetail = {
    task: makeTask(),
    parent: null,
    subtasks: [],
    comments: [],
    questions: [],
    activity: [],
    runs: [],
    followups: [],
    updates: [],
    activeRun: null,
    blockers: [],
    blocking: [],
    target: 'code',
    ...data,
  };
  return {
    data: detail,
    project,
    patch: vi.fn(),
    start: vi.fn(),
    starting: false,
    finish: vi.fn(),
    onOpenTask: vi.fn(),
    onNewSubtask: vi.fn(),
    onFollowUp: vi.fn(),
    goTo: vi.fn(),
    anchor: null,
    ...propOverrides,
  };
}

function renderTab(data: Partial<TaskDetail>, propOverrides: Partial<TabProps> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const props = makeProps(data, propOverrides);
  return render(
    <QueryClientProvider client={qc}>
      <EvidenceTab {...props} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('EvidenceTab', () => {
  it('shows the empty state when there is nothing to show', () => {
    renderTab({ runs: [] });
    expect(screen.getByText('No evidence yet')).toBeInTheDocument();
    expect(screen.getByText(/Steps attach it as they finish/)).toBeInTheDocument();
    // Nothing has ever run, so there is no branch to record anything against.
    expect(screen.queryByRole('button', { name: /Re-verify|Generate evidence/ })).not.toBeInTheDocument();
  });

  // Task #115: a done task that recorded nothing is precisely the one somebody
  // presses "Generate evidence" on, so the bar has to survive the empty state.
  it('offers Generate evidence on a done task that has no evidence yet', async () => {
    const user = userEvent.setup();
    const postSpy = vi.spyOn(api, 'post').mockResolvedValue({ mode: 'record', run_id: 9 });
    renderTab({ task: makeTask({ status: 'done' }), runs: [makeRun({ id: 1, run_number: 1 })] });

    expect(screen.getByText('No evidence yet')).toBeInTheDocument();
    // One action, not two: on a done task Generate evidence covers re-recording
    // the branch's own flows as well as writing the first one.
    expect(screen.queryByRole('button', { name: 'Re-verify' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Generate evidence/ }));
    expect(postSpy).toHaveBeenCalledWith('/api/tasks/1/evidence/generate');
  });

  it('names the empty state for cuts and offers no Re-verify or Generate evidence on a video task', () => {
    renderTab({ task: makeTask({ status: 'done' }), runs: [makeRun({ id: 1, run_number: 1 })], target: 'video' });
    expect(screen.getByText('No cuts yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Re-verify|Generate evidence/ })).not.toBeInTheDocument();
  });

  it('holds Generate evidence back while a run is still going', () => {
    renderTab({ task: makeTask({ status: 'running' }), runs: [makeRun({ id: 1, run_number: 1 })] });
    // A running task shows Re-verify's own disabled state, not Generate evidence.
    expect(screen.getByRole('button', { name: 'Re-verify' })).toBeDisabled();
  });

  it('groups by run, newest run open with its stage summary, older run collapsed with a count', () => {
    renderTab({
      runs: [
        makeRun({
          id: 1,
          run_number: 1,
          stages: [
            {
              id: 'plan',
              title: 'Plan',
              status: 'done',
              summary: 'Decided the approach.',
              session_id: null,
              attempts: 1,
              model: 'opus',
            },
          ],
        }),
        makeRun({
          id: 2,
          run_number: 2,
          stages: [
            {
              id: 'test',
              title: 'Test',
              status: 'done',
              summary: '14 passed, 0 failed.',
              session_id: null,
              attempts: 1,
              model: 'sonnet',
            },
          ],
        }),
      ],
    });

    // Newest run (2) is open, and its summary is visible.
    expect(screen.getByText('14 passed, 0 failed.')).toBeInTheDocument();
    // Older run (1) is collapsed - its summary is not rendered yet, but its
    // disclosure row names it with an item count.
    expect(screen.queryByText('Decided the approach.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Run 1/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Run 1/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('button', { name: /Run 2/ })).toHaveAttribute('aria-expanded', 'true');
  });

  it('expands an older run on click', async () => {
    const user = userEvent.setup();
    renderTab({
      runs: [
        makeRun({
          id: 1,
          run_number: 1,
          stages: [
            {
              id: 'plan',
              title: 'Plan',
              status: 'done',
              summary: 'Decided the approach.',
              session_id: null,
              attempts: 1,
              model: 'opus',
            },
          ],
        }),
        makeRun({
          id: 2,
          run_number: 2,
          stages: [
            {
              id: 'test',
              title: 'Test',
              status: 'done',
              summary: '14 passed, 0 failed.',
              session_id: null,
              attempts: 1,
              model: 'sonnet',
            },
          ],
        }),
      ],
    });

    expect(screen.queryByText('Decided the approach.')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Run 1/ }));
    expect(screen.getByText('Decided the approach.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Run 1/ })).toHaveAttribute('aria-expanded', 'true');
  });

  it('puts evidence with no run in a trailing "not from a run" group', () => {
    renderTab({
      runs: [makeRun({ id: 1, run_number: 1 })],
      attachments: [makeAttachment({ id: 5, run_id: null })],
    });
    expect(screen.getByText('Not from a run')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Login after the fix' })).toBeInTheDocument();
  });

  it('renders a storyboard for a recorded flow and keeps its stills out of the loose evidence', () => {
    const shot = makeAttachment({ id: 10, filename: '01.png', title: 'Open dashboard', set_id: 7, run_id: 1 });
    renderTab({
      runs: [makeRun({ id: 1, run_number: 1 })],
      attachments: [shot],
      evidence_sets: [
        makeSet({ steps: [{ name: 'Open dashboard', at: 0, status: 'passed', error: null, attachment_id: 10 }] }),
      ],
    });
    expect(
      screen.getByRole('region', { name: 'Recorded flow: Profile dropdown opens from the dashboard' }),
    ).toBeInTheDocument();
    // The storyboard shows the still once, as its own current-step image; it
    // is not shown again as a loose evidence figure alongside it.
    expect(screen.getAllByRole('img', { name: 'Open dashboard' })).toHaveLength(1);
  });

  it("pins a recording as its flow's baseline, calling the same endpoint as before", async () => {
    const user = userEvent.setup();
    const postSpy = vi.spyOn(api, 'post').mockResolvedValue({});
    renderTab({
      runs: [makeRun({ id: 1, run_number: 1 })],
      evidence_sets: [makeSet()],
    });

    await user.click(screen.getByRole('button', { name: /Pin as baseline/ }));
    expect(postSpy).toHaveBeenCalledWith('/api/tasks/1/evidence/7/baseline', { on: true });
  });

  it('re-verifies, calling the same endpoint as before', async () => {
    const user = userEvent.setup();
    const postSpy = vi.spyOn(api, 'post').mockResolvedValue({});
    renderTab({
      runs: [makeRun({ id: 1, run_number: 1 })],
      evidence_sets: [makeSet()],
    });

    await user.click(screen.getByRole('button', { name: 'Re-verify' }));
    expect(postSpy).toHaveBeenCalledWith('/api/tasks/1/reverify');
  });

  it('opens the run holding the anchored set and scrolls to it', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    renderTab(
      {
        runs: [makeRun({ id: 1, run_number: 1 }), makeRun({ id: 2, run_number: 2 })],
        evidence_sets: [makeSet({ id: 7, run_id: 1 })],
      },
      { anchor: anchors.evidence(7) },
    );

    await waitFor(() => expect(screen.getByRole('button', { name: /Run 1/ })).toHaveAttribute('aria-expanded', 'true'));
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    const el = document.querySelector(`[data-anchor="${anchors.evidence(7)}"]`);
    expect(el).not.toBeNull();
    expect(within(el as HTMLElement).getByRole('region')).toBeInTheDocument();
  });
});

describe('EvidenceTab - a video task', () => {
  const cutStep = { name: 'Intro', at: 0, status: 'passed' as const, error: null, attachment_id: null };
  const video = (id: number) => makeAttachment({ id, filename: 'cut.mp4', media_type: 'video/mp4', title: 'Cut' });
  const stages = [
    {
      id: 'storyboard',
      title: 'Storyboard',
      status: 'done' as const,
      summary: 'A very long storyboard summary that used to lead the tab.',
    },
  ];

  it('leads with the cuts newest first, keeps stage text behind a disclosure and never offers a baseline', async () => {
    const user = userEvent.setup();
    renderTab({
      target: 'video',
      runs: [makeRun({ id: 1, run_number: 1, stages: stages as unknown as Run['stages'] })],
      attachments: [video(20), video(21)],
      evidence_sets: [
        makeSet({ id: 1, flow: 'Video', video_attachment_id: 20, steps: [cutStep] }),
        makeSet({ id: 2, flow: 'Video', video_attachment_id: 21, steps: [cutStep] }),
      ],
    });
    const regions = screen.getAllByRole('region');
    expect(regions[0]).toHaveTextContent('cut 2');
    expect(regions[1]).toHaveTextContent('cut 1');
    expect(screen.queryByRole('button', { name: /baseline/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/very long storyboard summary/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stage notes and files' }));
    expect(screen.getByText(/very long storyboard summary/)).toBeInTheDocument();
  });
});
