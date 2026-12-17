import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BulkMergeJob } from '../../api';
import { MergeAllPanel } from './MergeAllPanel';

// docs/product-tasks-plan.md, Phase 4c: a task with more than one PR merges
// them in dependency order, and the panel states that order rather than only
// showing one row per task the way it always has.

afterEach(() => cleanup());

function job(items: BulkMergeJob['items'], status: BulkMergeJob['status'] = 'running'): BulkMergeJob {
  return { status, items, started_at: new Date().toISOString(), finished_at: null };
}

describe('MergeAllPanel - merge order', () => {
  it('states the merge order for a task with more than one PR', () => {
    render(
      <MergeAllPanel
        job={job([
          { task_id: 1, title: 'Cross-repo change', status: 'merging', error: null, repos: ['backend', 'web'] },
        ])}
        onDismiss={() => {}}
      />,
    );

    expect(screen.getByText('Merge order: backend, web')).toBeInTheDocument();
  });

  it('names every repository, in order, for a three-way task', () => {
    render(
      <MergeAllPanel
        job={job([
          {
            task_id: 1,
            title: 'Touches everything',
            status: 'pending',
            error: null,
            repos: ['backend', 'web', 'mobile'],
          },
        ])}
        onDismiss={() => {}}
      />,
    );

    expect(screen.getByText('Merge order: backend, web, mobile')).toBeInTheDocument();
  });

  it('shows no merge order for a single-repository task', () => {
    render(
      <MergeAllPanel
        job={job([{ task_id: 1, title: 'Plain task', status: 'merged', error: null, repos: ['backend'] }])}
        onDismiss={() => {}}
      />,
    );

    expect(screen.queryByText(/Merge order:/)).not.toBeInTheDocument();
  });

  it('shows no merge order when the payload carries none at all', () => {
    render(
      <MergeAllPanel
        job={job([{ task_id: 1, title: 'Older payload shape', status: 'merged', error: null }])}
        onDismiss={() => {}}
      />,
    );

    expect(screen.queryByText(/Merge order:/)).not.toBeInTheDocument();
  });

  it('keeps each task’s own order separate from its siblings’', () => {
    render(
      <MergeAllPanel
        job={job([
          { task_id: 1, title: 'First', status: 'merged', error: null, repos: ['backend', 'web'] },
          { task_id: 2, title: 'Second', status: 'pending', error: null, repos: ['mobile', 'web'] },
        ])}
        onDismiss={() => {}}
      />,
    );

    expect(screen.getByText('Merge order: backend, web')).toBeInTheDocument();
    expect(screen.getByText('Merge order: mobile, web')).toBeInTheDocument();
  });

  it('still lets the finished summary be dismissed', async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(
      <MergeAllPanel
        job={job(
          [{ task_id: 1, title: 'Done task', status: 'merged', error: null, repos: ['backend', 'web'] }],
          'done',
        )}
        onDismiss={onDismiss}
      />,
    );

    await user.click(screen.getByTitle('Dismiss'));

    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
