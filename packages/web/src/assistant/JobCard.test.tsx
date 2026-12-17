import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { JobCard } from './JobCard';
import type { JobState } from './jobs';

afterEach(cleanup);

const base: JobState = {
  job: {
    id: 5,
    user_id: 7,
    session_id: null,
    project_id: null,
    goal: 'tidy the desktop',
    status: 'running',
    model: '',
    attempt: 1,
    summary: '',
    cost_usd: 0,
    created_at: '2026-10-01T10:00:00.000Z',
    updated_at: '2026-10-01T10:00:00.000Z',
    finished_at: null,
  },
  steps: [
    { tool: 'fs.list', detail: 'list the desktop', decision: 'allow', ok: true, text: 'a.txt' },
    { tool: 'fs.move', detail: 'move a.txt', decision: 'allow', ok: null, text: '' },
  ],
  confirmation: null,
  retry: 0,
};

const withStatus = (status: JobState['job']['status'], over: Partial<JobState> = {}): JobState => ({
  ...base,
  ...over,
  job: { ...base.job, status, ...(over.job ?? {}) },
});

function setup(state: JobState) {
  const h = { onAllow: vi.fn(), onDeny: vi.fn(), onStop: vi.fn(), onSay: vi.fn() };
  render(<JobCard state={state} {...h} />);
  return h;
}

describe('JobCard', () => {
  it('shows the goal, the pill and one row per step in plain words', () => {
    setup(base);
    expect(screen.getByText('tidy the desktop')).toBeInTheDocument();
    expect(screen.getByText('Working')).toBeInTheDocument();
    expect(screen.getByText('list the desktop')).toBeInTheDocument();
    expect(screen.getByText('move a.txt')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('stops a running job', async () => {
    const h = setup(base);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Stop' }));
    expect(h.onStop).toHaveBeenCalledTimes(1);
  });

  it('asks before a step and sends Allow, Deny and a typed hint', async () => {
    const user = userEvent.setup();
    const h = setup(withStatus('waiting', { confirmation: { id: 3, summary: 'delete a.txt' } }));
    expect(screen.getByText('Needs your OK')).toBeInTheDocument();
    expect(screen.getByText('Friday wants to: delete a.txt')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Allow' }));
    expect(h.onAllow).toHaveBeenCalledWith(3);
    await user.click(screen.getByRole('button', { name: 'Deny' }));
    expect(h.onDeny).toHaveBeenCalledWith(3);

    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    await user.type(screen.getByLabelText('Or tell it what to do instead'), 'use the other folder');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(h.onSay).toHaveBeenCalledWith('use the other folder');
  });

  it('shows the summary and no Stop once the job is done', () => {
    setup(withStatus('done', { job: { ...base.job, status: 'done', summary: 'Moved four files.' } }));
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.getByText('Moved four files.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument();
  });

  it('notes a second attempt', () => {
    setup(withStatus('running', { retry: 2 }));
    expect(screen.getByText('Second attempt')).toBeInTheDocument();
  });

  it.each([
    ['failed', 'Failed'],
    ['needs_person', 'Needs you'],
    ['stopped', 'Stopped'],
  ] as const)('labels a %s job %s', (status, label) => {
    setup(withStatus(status));
    expect(screen.getByText(label)).toBeInTheDocument();
  });
});

describe('JobCard while resuming', () => {
  it('says Resuming instead of asking again', () => {
    setup(withStatus('waiting', { resuming: true }));
    expect(screen.getByText('Resuming...')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Allow' })).not.toBeInTheDocument();
    expect(screen.getByText('Working')).toBeInTheDocument();
  });
});

describe('JobCard skill proposal', () => {
  const proposal = { versionId: 9, skillId: 4, name: 'Rename files', isNew: true };

  it('offers to remember the procedure and sends Yes and No with the version id', async () => {
    const h = { onAllow: vi.fn(), onDeny: vi.fn(), onStop: vi.fn(), onSay: vi.fn() };
    const onAcceptSkill = vi.fn();
    const onRejectSkill = vi.fn();
    const user = userEvent.setup();
    render(
      <JobCard
        state={withStatus('done', { proposal, job: { summary: 'Renamed them' } as JobState['job'] })}
        {...h}
        onAcceptSkill={onAcceptSkill}
        onRejectSkill={onRejectSkill}
      />,
    );
    expect(screen.getByText('Friday can remember how to do this: "Rename files"')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Yes' }));
    expect(onAcceptSkill).toHaveBeenCalledWith(9);
    await user.click(screen.getByRole('button', { name: 'No' }));
    expect(onRejectSkill).toHaveBeenCalledWith(9);
  });

  it('shows nothing without a proposal', () => {
    setup(withStatus('done'));
    expect(screen.queryByTestId('skill-proposal')).not.toBeInTheDocument();
  });
});
