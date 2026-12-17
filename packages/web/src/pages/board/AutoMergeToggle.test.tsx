import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AutoMergeToggle } from './AutoMergeToggle';
import type { ProjectDetail } from '../../api';

// The board toolbar's auto-merge switch: its own on/off, default off.

const base: ProjectDetail['project'] = {
  id: 7,
  name: 'Smoke',
  role: 'admin',
  auto_run: false,
  max_concurrent: 2,
  max_run_cost: 0,
  auto_approve_plans: false,
  path: '/tmp/smoke',
  prefix: null,
  default_repo_id: null,
  github_account: null,
};

describe('AutoMergeToggle', () => {
  it('reads off when the project never set it, and on when it did', () => {
    const { rerender } = render(<AutoMergeToggle project={base} onChange={vi.fn()} />);
    expect(screen.getByRole('switch', { name: 'Auto-merge' })).toHaveAttribute('aria-checked', 'false');
    rerender(<AutoMergeToggle project={{ ...base, auto_merge: true }} onChange={vi.fn()} />);
    expect(screen.getByRole('switch', { name: 'Auto-merge' })).toHaveAttribute('aria-checked', 'true');
  });

  it('asks for the opposite of what it shows', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { rerender } = render(<AutoMergeToggle project={base} onChange={onChange} />);
    await user.click(screen.getByRole('switch'));
    expect(onChange).toHaveBeenLastCalledWith(true);
    rerender(<AutoMergeToggle project={{ ...base, auto_merge: true }} onChange={onChange} />);
    await user.click(screen.getByRole('switch'));
    expect(onChange).toHaveBeenLastCalledWith(false);
  });
});
