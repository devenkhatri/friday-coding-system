import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AutopilotControl } from './AutopilotControl';
import { runModeOf, runModePatch } from './runMode';
import type { ProjectDetail } from '../../api';

// The board toolbar's three-way run control: Paused / Auto-run / Autopilot.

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

const radio = (name: string) => screen.getByRole('radio', { name });

describe('AutopilotControl', () => {
  it.each([
    [{ auto_run: false, autopilot: false }, 'Paused'],
    [{ auto_run: true, autopilot: false }, 'Auto-run'],
    [{ auto_run: true, autopilot: true }, 'Autopilot'],
    [{ auto_run: false, autopilot: true }, 'Paused'],
  ])('reads %o as %s', (flags, label) => {
    render(<AutopilotControl project={{ ...base, ...flags }} onChange={vi.fn()} />);
    expect(radio(label)).toHaveAttribute('aria-checked', 'true');
    expect(screen.getAllByRole('radio').filter(r => r.getAttribute('aria-checked') === 'true')).toHaveLength(1);
  });

  it('sends the mode pressed, and never re-sends the one already selected', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<AutopilotControl project={{ ...base, auto_run: true }} onChange={onChange} />);

    await user.click(radio('Auto-run'));
    expect(onChange).not.toHaveBeenCalled();
    await user.click(radio('Autopilot'));
    expect(onChange).toHaveBeenLastCalledWith('autopilot');
    await user.click(radio('Paused'));
    expect(onChange).toHaveBeenLastCalledWith('paused');
  });

  it('maps every mode to both flags, so a stale one never lingers', () => {
    expect(runModePatch('paused')).toEqual({ auto_run: false, autopilot: false });
    expect(runModePatch('auto')).toEqual({ auto_run: true, autopilot: false });
    expect(runModePatch('autopilot')).toEqual({ auto_run: true, autopilot: true });
    expect(runModeOf({ ...base, auto_run: true, autopilot: true })).toBe('autopilot');
  });

  it('names the breaker pause on the button, and pressing it again resumes', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <AutopilotControl
        project={{ ...base, auto_run: true, autopilot: true, autopilot_paused_reason: 'Three tasks in a row parked.' }}
        onChange={onChange}
      />,
    );

    const paused = radio('Autopilot paused');
    expect(paused).toHaveAttribute('aria-checked', 'true');
    expect(paused).toHaveAttribute('title', expect.stringContaining('Three tasks in a row parked.'));
    await user.click(paused);
    expect(onChange).toHaveBeenCalledWith('autopilot');
  });
});
