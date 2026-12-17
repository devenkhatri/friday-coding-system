import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { JobCard } from './JobCard';
import type { JobState, JobStep } from './jobs';

afterEach(cleanup);

const state = (status: JobState['job']['status'], steps: JobStep[], over: Partial<JobState> = {}): JobState => ({
  job: {
    id: 5,
    user_id: 7,
    session_id: null,
    project_id: null,
    goal: 'tidy the desktop',
    status,
    model: '',
    attempt: 1,
    summary: '',
    cost_usd: 0,
    created_at: '2026-10-01T10:00:00.000Z',
    updated_at: '2026-10-01T10:00:00.000Z',
    finished_at: null,
  },
  steps,
  confirmation: null,
  retry: 0,
  ...over,
});

function show(s: JobState) {
  render(<JobCard state={s} onAllow={vi.fn()} onDeny={vi.fn()} onStop={vi.fn()} onSay={vi.fn()} />);
}

describe('JobCard steps', () => {
  it('phrases a step and keeps the raw detail in the title', () => {
    show(
      state('running', [
        { tool: 'app.open', detail: 'app.open {"name":"Calculator"}', decision: 'allow', ok: true, text: '' },
      ]),
    );
    expect(screen.getByText('Opened Calculator')).toHaveAttribute('title', 'app.open {"name":"Calculator"}');
    expect(screen.queryByText(/\{"name"/)).not.toBeInTheDocument();
  });

  it('shows a call made while the job was parked as muted and skipped, not failed', () => {
    show(
      state('waiting', [
        { tool: 'fs.delete', detail: 'job is waiting', decision: 'refused', ok: false, text: 'job is waiting' },
      ]),
    );
    expect(screen.getByText('Skipped while waiting')).toBeInTheDocument();
    expect(screen.queryByLabelText('failed')).not.toBeInTheDocument();
    expect(screen.getByLabelText('skipped')).toBeInTheDocument();
  });

  it('still marks another refusal as failed', () => {
    show(
      state('running', [
        { tool: 'fs.delete', detail: 'stopped: kill switch', decision: 'refused', ok: false, text: '' },
      ]),
    );
    expect(screen.getByLabelText('failed')).toBeInTheDocument();
  });

  it('scrolls a long step list on its own and keeps the confirmation outside it', () => {
    const steps: JobStep[] = Array.from({ length: 40 }, (_, i) => ({
      tool: 'fs.read',
      detail: `fs.read {"path":"C:/a/f${i}.txt"}`,
      decision: 'allow',
      ok: true,
      text: '',
    }));
    show(state('waiting', steps, { confirmation: { id: 3, summary: 'delete a.txt' } }));
    const list = screen.getByTestId('job-steps');
    expect(list.className).toContain('max-h-[40vh]');
    expect(list.className).toContain('overflow-y-auto');
    expect(list).not.toContainElement(screen.getByText('Friday wants to: delete a.txt'));
    expect(list).not.toContainElement(screen.getByLabelText('Or tell it what to do instead'));
  });
});

describe('JobCard step scrolling', () => {
  it('scrolls the list to the bottom when a step arrives while running', () => {
    const spy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900);
    const mk = (n: number): JobStep[] =>
      Array.from({ length: n }, () => ({
        tool: 'ui.tree',
        detail: 'ui.tree {}',
        decision: 'allow',
        ok: true,
        text: '',
      }));
    const h = { onAllow: vi.fn(), onDeny: vi.fn(), onStop: vi.fn(), onSay: vi.fn() };
    const { rerender } = render(<JobCard state={state('running', mk(1))} {...h} />);
    const list = screen.getByTestId('job-steps');
    list.scrollTop = 0;
    rerender(<JobCard state={state('running', mk(2))} {...h} />);
    expect(list.scrollTop).toBe(900);
    spy.mockRestore();
  });
});
