import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UmbrellaCard } from './UmbrellaCard';
import type { Task } from '../../api';

// docs/workflow-simplification-plan.md, Phase 4, "Long plans": once every
// current child of a plan-born umbrella is done, the card offers Next wave -
// running the same doc breakdown route the plan document's own "Break down"
// action uses, and handing the result to whoever asked for the card so it can
// open the review dialog.

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  Toaster: () => null,
}));

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 10,
    project_id: 7,
    parent_id: null,
    title: 'Ship the onboarding flow',
    description: '',
    status: 'done',
    priority: 'P1',
    assignee_id: null,
    workflow_id: null,
    effort_level: 'standard',
    autopilot: false,
    repo_ids: [],
    due_date: null,
    position: 0,
    label_ids: [],
    created_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-09-01T00:00:00.000Z',
    task_number: 1,
    ...overrides,
  };
}

const labelById = new Map<number, { color: string; name: string }>();
const memberById = new Map<number, { name: string; avatar_color: string }>();

const baseProps = {
  t: makeTask(),
  prefix: 'FRI',
  subtasks: [],
  blockers: undefined,
  labelById,
  memberById,
  onOpen: vi.fn(),
  onOpenChild: vi.fn(),
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('UmbrellaCard Next wave', () => {
  it('does not show Next wave when the umbrella has no plan document', () => {
    render(<UmbrellaCard {...baseProps} counts={{ total: 3, done: 3 }} projectId="7" planDocId={null} />);
    expect(screen.queryByRole('button', { name: /Next wave/i })).not.toBeInTheDocument();
  });

  it('does not show Next wave while children are still unfinished', () => {
    render(
      <UmbrellaCard {...baseProps} counts={{ total: 3, done: 2 }} projectId="7" planDocId={4} onNextWave={vi.fn()} />,
    );
    expect(screen.queryByRole('button', { name: /Next wave/i })).not.toBeInTheDocument();
  });

  it('shows Next wave once every child is done and the umbrella has a plan document', () => {
    render(
      <UmbrellaCard {...baseProps} counts={{ total: 3, done: 3 }} projectId="7" planDocId={4} onNextWave={vi.fn()} />,
    );
    expect(screen.getByRole('button', { name: /Next wave/i })).toBeInTheDocument();
  });

  it('clicking it calls the doc breakdown route and hands the result to onNextWave', async () => {
    const user = userEvent.setup();
    const result = { tasks: [], cost_usd: 0, session_id: 99 };
    const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
      if (url === '/api/projects/7/docs/4/breakdown' && opts.method === 'POST') {
        return { ok: true, status: 200, json: async () => result } as Response;
      }
      throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const onNextWave = vi.fn();

    render(
      <UmbrellaCard
        {...baseProps}
        counts={{ total: 3, done: 3 }}
        projectId="7"
        planDocId={4}
        onNextWave={onNextWave}
      />,
    );
    await user.click(screen.getByRole('button', { name: /Next wave/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/7/docs/4/breakdown',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(onNextWave).toHaveBeenCalledWith(result);
  });
});

describe('UmbrellaCard Autopilot badge', () => {
  it.each([
    ['feature', 'Autopilot · feature'],
    ['project', 'Autopilot · project'],
  ] as const)('says a feature driven by its %s is on Autopilot', (by, text) => {
    render(
      <UmbrellaCard {...baseProps} t={makeTask({ driving: true, driving_by: by })} counts={{ total: 3, done: 1 }} />,
    );
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('shows no badge on a feature nobody drives', () => {
    render(
      <UmbrellaCard {...baseProps} t={makeTask({ driving: false, driving_by: null })} counts={{ total: 3, done: 1 }} />,
    );
    expect(screen.queryByText(/^Autopilot/)).not.toBeInTheDocument();
  });
});

describe('UmbrellaCard row', () => {
  it('wraps its chips below the title as one group instead of squeezing the title', () => {
    render(<UmbrellaCard {...baseProps} counts={{ total: 3, done: 1 }} />);
    const row = screen.getByTestId('umbrella-row');
    expect(row).toHaveClass('flex-wrap');
    const chips = screen.getByText('Umbrella').closest('div.ml-auto');
    expect(chips).not.toBeNull();
    expect(row).toContainElement(chips as HTMLElement);
  });
});
