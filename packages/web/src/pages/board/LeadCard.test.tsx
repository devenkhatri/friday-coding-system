import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LeadCard } from './LeadCard';
import type { BoardLeadRepo, BoardQuestion, BoardRun, StageState, Task } from '../../api';

// docs/product-tasks-plan.md's grouped run console: one card for a product
// task's lead run and its repositories, replacing the pair of RunStrip.tsx
// strips (one per repo plus a parked lead) that used to show the same task
// twice with no way to tell where a repository's work actually went.

function makeStage(over: Partial<StageState> = {}): StageState {
  return {
    id: 'implement',
    title: 'Implement',
    status: 'running',
    summary: '',
    session_id: null,
    attempts: 1,
    model: 'opus',
    ...over,
  };
}

function makeLeadRun(over: Partial<BoardRun> = {}): BoardRun {
  return {
    id: 100,
    task_id: 1,
    workflow_name: 'Feature',
    status: 'running',
    stages: [makeStage({ id: 'scope', title: 'Scope', status: 'done' }), makeStage({ status: 'running' })],
    stage_index: 1,
    cost_usd: 0,
    started_at: new Date().toISOString(),
    last_line: '',
    repo_id: null,
    repo_name: null,
    scope: 'project',
    parked: true,
    ...over,
  };
}

function makeChildRun(over: Partial<BoardRun> = {}): BoardRun {
  return {
    id: 101,
    task_id: 1,
    workflow_name: 'Feature',
    status: 'running',
    stages: [makeStage({ id: 'implement', title: 'Implement', status: 'running' })],
    stage_index: 0,
    cost_usd: 0,
    started_at: new Date().toISOString(),
    last_line: '> Bash sed -n "80,100p" src/file.ts',
    repo_id: 1,
    repo_name: 'nvocc-backend',
    scope: 'repo',
    parked: false,
    ...over,
  };
}

function makeTask(over: Partial<Task> = {}): Task {
  return {
    effort_level: 'standard',
    autopilot: false,
    id: 1,
    project_id: 7,
    parent_id: null,
    title: 'Add a company from the topbar switcher',
    description: '',
    status: 'running',
    priority: 'P2',
    assignee_id: null,
    workflow_id: 20,
    repo_ids: [1, 2],
    due_date: null,
    position: 1000,
    label_ids: [],
    created_at: new Date().toISOString(),
    updated_at: null,
    task_number: 1,
    spec_version: 1,
    ...over,
  };
}

function repo(over: Partial<BoardLeadRepo> = {}): BoardLeadRepo {
  return {
    repo_id: 1,
    repo_name: 'nvocc-backend',
    state: 'running',
    run_id: 101,
    pr_url: null,
    waiting_on: [],
    ...over,
  };
}

function makeQuestion(over: Partial<BoardQuestion> = {}): BoardQuestion {
  return {
    id: 9,
    task_id: 1,
    run_id: 101,
    question: 'Should the dialog open as a modal or a slide-over?',
    options: ['Modal', 'Slide-over'],
    context: '',
    kind: 'question',
    stage_id: 'implement',
    created_at: new Date().toISOString(),
    deciding: false,
    ...over,
  };
}

function renderCard(over: Partial<Parameters<typeof LeadCard>[0]> = {}) {
  const props: Parameters<typeof LeadCard>[0] = {
    lead: { run_id: 100, task_id: 1, repos: [] },
    run: makeLeadRun(),
    task: makeTask(),
    prefix: 'SMK',
    children: [],
    questionByRun: new Map(),
    liveLines: {},
    busy: false,
    onOpen: vi.fn(),
    onOpenPlan: vi.fn(),
    onOpenComposer: vi.fn(),
    onAnswer: vi.fn(),
    onCancel: vi.fn(),
    ...over,
  };
  return { ...render(<LeadCard {...props} />), props };
}

afterEach(() => cleanup());

describe('LeadCard', () => {
  it('says how many repositories a parked lead is working in, and how many are done', () => {
    renderCard({
      run: makeLeadRun({ parked: true }),
      lead: {
        run_id: 100,
        task_id: 1,
        repos: [
          repo({ repo_id: 1, repo_name: 'nvocc-backend', state: 'done', pr_url: 'https://x/pr/42' }),
          repo({ repo_id: 2, repo_name: 'nvocc-frontend', state: 'running', run_id: 102 }),
        ],
      },
    });
    expect(screen.getByText('· Working in 2 repositories')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 done')).toBeInTheDocument();
  });

  it('shows the singular for one active repository', () => {
    renderCard({
      run: makeLeadRun({ parked: true }),
      lead: { run_id: 100, task_id: 1, repos: [repo({ state: 'running' })] },
    });
    expect(screen.getByText('· Working in 1 repository')).toBeInTheDocument();
  });

  it('shows the stage title and model for a lead that is not parked', () => {
    renderCard({
      run: makeLeadRun({
        parked: false,
        stages: [makeStage({ id: 'verify', title: 'Verify', status: 'running', model: 'opus' })],
        stage_index: 0,
      }),
      lead: { run_id: 100, task_id: 1, repos: [repo({ state: 'done' })] },
    });
    expect(screen.getByTitle('Stage: Verify')).toHaveTextContent('Verify');
    expect(screen.getByTitle('Agent: opus')).toHaveTextContent('opus');
  });

  it('shows a running row with the repo name, its stage, model, and live line', () => {
    const child = makeChildRun({ id: 101, repo_name: 'nvocc-backend' });
    renderCard({
      children: [child],
      lead: { run_id: 100, task_id: 1, repos: [repo({ run_id: 101, state: 'running' })] },
    });
    expect(screen.getByText('nvocc-backend')).toBeInTheDocument();
    expect(screen.getByTitle('Stage: Implement')).toBeInTheDocument();
    expect(screen.getByTitle('Agent: opus')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: child.last_line })).toBeInTheDocument();
  });

  it('says which repository a queued row is waiting on', () => {
    renderCard({
      lead: {
        run_id: 100,
        task_id: 1,
        repos: [
          repo({
            repo_id: 2,
            repo_name: 'nvocc-frontend',
            state: 'queued',
            run_id: null,
            waiting_on: ['nvocc-backend'],
          }),
        ],
      },
    });
    expect(screen.getByText('Waiting on nvocc-backend')).toBeInTheDocument();
  });

  it('says a skipped repository needed no changes', () => {
    renderCard({
      lead: {
        run_id: 100,
        task_id: 1,
        repos: [repo({ repo_id: 3, repo_name: 'nvocc-mobile', state: 'skipped', run_id: null })],
      },
    });
    expect(screen.getByText('nvocc-mobile')).toBeInTheDocument();
    expect(screen.getByText('No changes needed')).toBeInTheDocument();
  });

  it('links a done row to its pull request', () => {
    renderCard({
      lead: {
        run_id: 100,
        task_id: 1,
        repos: [repo({ state: 'done', pr_url: 'https://github.com/acme/nvocc-backend/pull/42' })],
      },
    });
    const link = screen.getByRole('link', { name: /PR #42/ });
    expect(link).toHaveAttribute('href', 'https://github.com/acme/nvocc-backend/pull/42');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noreferrer');
  });

  it("renders a child gate's answers and calls onAnswer with that child's question", async () => {
    const user = userEvent.setup();
    const question = makeQuestion({ run_id: 101 });
    const { props } = renderCard({
      children: [makeChildRun({ id: 101 })],
      questionByRun: new Map([[101, question]]),
      lead: { run_id: 100, task_id: 1, repos: [repo({ run_id: 101, state: 'waiting' })] },
    });
    expect(screen.getByText(question.question)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Modal' }));
    expect(props.onAnswer).toHaveBeenCalledWith(question, 'Modal');
  });

  it('calls onCancel, not onOpen, from the cancel button', async () => {
    const user = userEvent.setup();
    const { props } = renderCard();
    await user.click(screen.getByTitle('Cancel task run'));
    expect(props.onCancel).toHaveBeenCalled();
    expect(props.onOpen).not.toHaveBeenCalled();
  });

  it("renders the lead's own question with its own answers", async () => {
    const user = userEvent.setup();
    const question = makeQuestion({ run_id: 100, question: 'Go ahead?', options: ['Approve'] });
    const { props } = renderCard({
      questionByRun: new Map([[100, question]]),
      lead: { run_id: 100, task_id: 1, repos: [] },
    });
    expect(screen.getByText('Go ahead?')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(props.onAnswer).toHaveBeenCalledWith(question, 'Approve');
  });
});
