import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { JobLine } from './JobLine';
import type { JobState } from './jobs';

vi.mock('./assistantContext', () => ({
  useAssistant: () => ({ stopJob: vi.fn(), confirmJob: vi.fn(), denyJob: vi.fn(), sayToJob: vi.fn() }),
}));

afterEach(cleanup);

const done: JobState = {
  job: {
    id: 5,
    user_id: 7,
    session_id: null,
    project_id: null,
    goal: 'tidy the desktop',
    status: 'done',
    model: '',
    attempt: 1,
    summary: 'Moved four files.',
    cost_usd: 0,
    created_at: '2026-10-01T10:00:00.000Z',
    updated_at: '2026-10-01T10:00:00.000Z',
    finished_at: null,
  },
  steps: [],
  confirmation: null,
  retry: 0,
};

describe('JobLine', () => {
  it('shows the summary when it is not already the headline', () => {
    render(<JobLine state={done} headline="Something else" />);
    expect(screen.getByText('Moved four files.')).toBeInTheDocument();
  });

  it('does not repeat the summary when it is the headline', () => {
    render(<JobLine state={done} headline="Moved four files." />);
    expect(screen.queryByText('Moved four files.')).not.toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
  });
});
