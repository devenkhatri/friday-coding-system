import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ProjectDetail } from '../../api';
import { BoardToolbar, type BoardToolbarProps } from './BoardToolbar';

vi.mock('../../components/Portability', () => ({ ImportTaskButton: () => <button>Import task</button> }));

function props(over: Partial<ProjectDetail['project']> = {}, extra: Partial<BoardToolbarProps> = {}) {
  const project = {
    project: {
      id: 7,
      name: 'Smoke',
      role: 'admin',
      auto_run: true,
      autopilot: true,
      max_concurrent: 2,
      max_run_cost: 0,
      auto_approve_plans: false,
      path: '/tmp/smoke',
      prefix: null,
      default_repo_id: null,
      github_account: null,
      ...over,
    },
    members: [],
    labels: [],
  } as unknown as ProjectDetail;
  const p: BoardToolbarProps = {
    project,
    needYou: { count: 2, tasks: {} },
    pendingProposals: 0,
    runningCount: 1,
    draftsFailed: 0,
    draftsReady: 0,
    draftingCount: 0,
    askingCount: 0,
    reviewCount: 0,
    doneToday: 0,
    activeRunCount: 1,
    needYouOnly: false,
    filterAssignee: '',
    filterLabel: '',
    onNewTask: vi.fn(),
    onToggleNeedYou: vi.fn(),
    onOpenDone: vi.fn(),
    onOpenTask: vi.fn(),
    onRunMode: vi.fn(),
    onAutoMerge: vi.fn(),
    onStopAll: vi.fn(),
    onFilterAssignee: vi.fn(),
    onFilterLabel: vi.fn(),
    ...extra,
  };
  return p;
}

describe('BoardToolbar', () => {
  it('states why Autopilot paused itself as visible text, not only a tooltip', () => {
    render(<BoardToolbar {...props({ autopilot_paused_reason: 'Three tasks in a row parked.' })} />);
    expect(screen.getByRole('status')).toHaveTextContent('Autopilot paused itself: Three tasks in a row parked.');
  });

  it('shows no paused line when Autopilot is running normally', () => {
    render(<BoardToolbar {...props()} />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('keeps every control present and wraps instead of scrolling sideways', () => {
    const { container } = render(<BoardToolbar {...props()} />);
    for (const name of [/New task/, /Paused/, /Auto-run/, /^Autopilot/, /Auto-merge/, /Stop all/, /Import task/]) {
      expect(screen.getAllByText(name).length).toBeGreaterThan(0);
    }
    expect(screen.getByText(/need you/)).toBeInTheDocument();
    const bar = container.firstElementChild as HTMLElement;
    expect(bar.className).toContain('flex-wrap');
    expect(bar.className).not.toContain('overflow-x-auto');
  });
});
