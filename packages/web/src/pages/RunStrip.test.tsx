import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RunStrip } from './Board';
import type { BoardQuestion, BoardRun, StageState, Task } from '../api';

// The run console is where the operator watches the machine work, so a strip has to
// answer "what is running, under which workflow, and who is doing it" without being
// opened - and a blocked one has to put every way out of the block on one line.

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

function makeRun(over: Partial<BoardRun> = {}): BoardRun {
  return {
    id: 11,
    task_id: 1,
    workflow_name: 'Feature',
    status: 'running',
    stages: [makeStage({ id: 'plan', title: 'Plan', status: 'done' }), makeStage()],
    stage_index: 1,
    cost_usd: 0,
    started_at: new Date().toISOString(),
    last_line: '',
    repo_id: 1,
    scope: 'repo',
    repo_name: 'repo',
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
    title: 'A real ticket',
    description: '',
    status: 'running',
    priority: 'P2',
    assignee_id: null,
    workflow_id: 20,
    repo_ids: [1],
    due_date: null,
    position: 1000,
    label_ids: [],
    created_at: new Date().toISOString(),
    updated_at: null,
    task_number: 4,
    spec_version: 1,
    ...over,
  };
}

function makeQuestion(over: Partial<BoardQuestion> = {}): BoardQuestion {
  return {
    id: 9,
    task_id: 1,
    run_id: 11,
    question: 'Review the "Plan" stage output.',
    options: ['Approve and continue', 'Request changes (add a note)', 'Abort run'],
    context: 'Gate on stage "Plan"',
    kind: 'gate',
    stage_id: 'plan',
    created_at: new Date().toISOString(),
    deciding: false,
    ...over,
  };
}

function renderStrip(over: Partial<Parameters<typeof RunStrip>[0]> = {}) {
  const props = {
    run: makeRun(),
    task: makeTask(),
    prefix: 'SMK',
    question: undefined,
    liveLine: '',
    busy: false,
    onOpen: vi.fn(),
    onOpenPlan: vi.fn(),
    onOpenComposer: vi.fn(),
    onAnswer: vi.fn(),
    onCancel: vi.fn(),
    ...over,
  };
  return { ...render(<RunStrip {...props} />), props };
}

afterEach(() => cleanup());

describe('RunStrip', () => {
  it('names the workflow, the stage it is on and the agent running it', () => {
    renderStrip();
    expect(screen.getByTitle('Workflow: Feature')).toHaveTextContent('Feature');
    expect(screen.getByTitle('Stage: Implement')).toHaveTextContent('Implement');
    expect(screen.getByTitle('Agent: opus')).toHaveTextContent('opus');
  });

  it('still shows the workflow and agent while the run is blocked on a question', () => {
    renderStrip({ question: makeQuestion() });
    expect(screen.getByTitle('Workflow: Feature')).toBeInTheDocument();
    expect(screen.getByTitle('Agent: opus')).toBeInTheDocument();
  });

  it('puts View plan on the same row as the gate answers', () => {
    renderStrip({ question: makeQuestion() });
    const viewPlan = screen.getByRole('button', { name: /View plan/ });
    const row = viewPlan.parentElement!;
    expect(row.className).toContain('flex-wrap');
    for (const o of ['Approve and continue', 'Request changes (add a note)', 'Abort run']) {
      expect(within(row).getByRole('button', { name: o })).toBeInTheDocument();
    }
  });

  it('offers no View plan for a gate on another stage', () => {
    renderStrip({ question: makeQuestion({ stage_id: 'review' }) });
    expect(screen.queryByRole('button', { name: /View plan/ })).not.toBeInTheDocument();
  });

  it('opens the composer, not the ticket, when the live line is clicked', async () => {
    const user = userEvent.setup();
    const { props } = renderStrip({ liveLine: 'writing the migration...' });

    await user.click(screen.getByRole('button', { name: 'writing the migration...' }));
    expect(props.onOpenComposer).toHaveBeenCalled();
    expect(props.onOpen).not.toHaveBeenCalled();
  });

  it('shows no live line, and so no second input, when there is nothing to show', () => {
    renderStrip({ liveLine: '' });
    expect(screen.queryByTitle('Open the composer to steer this run')).not.toBeInTheDocument();
  });

  // Bug #99: a two-repo task runs once per repo, so the console gets two strips
  // for one ticket. They carry the same task number, the same title, the same
  // workflow - the repo is the only thing that separates them, and the strip
  // never prints it, so the pair reads as the same work started twice.
  it('names the repo a strip is working in, so two runs of one task are told apart', () => {
    const bothRepos = makeTask({ repo_ids: [1, 2] });
    renderStrip({ run: makeRun({ id: 11, repo_name: 'api-service' }), task: bothRepos });
    expect(screen.getByText('api-service')).toBeInTheDocument();

    cleanup();
    renderStrip({ run: makeRun({ id: 12, repo_name: 'web-client' }), task: bothRepos });
    expect(screen.getByText('web-client')).toBeInTheDocument();
  });

  // The other half of the same bug: a single-repo task has nothing to
  // disambiguate, so the strip must not grow a label there.
  it('says nothing about the repo when the task only has one', () => {
    renderStrip({ run: makeRun({ repo_name: 'api-service' }), task: makeTask({ repo_ids: [1] }) });
    expect(screen.queryByText('api-service')).not.toBeInTheDocument();
  });

  // Product tasks plan, Phase 2e: a project-scope run works in a workspace that
  // holds every repository at once, so it is never one of the per-repo strips
  // above - it says "project" regardless of how many repos the task has, even
  // just the one that would otherwise say nothing at all.
  it('names a project-scope run "project", even on a one-repo task', () => {
    renderStrip({
      run: makeRun({ scope: 'project', repo_id: null, repo_name: null }),
      task: makeTask({ repo_ids: [1] }),
    });
    expect(screen.getByTitle('Runs once for the whole task, in a workspace with every repository')).toHaveTextContent(
      'project',
    );
  });

  // A run can outlive the repo row it points to (repo deleted mid-run), so the
  // board sends repo_name: null for it. The strip must not render an empty
  // label - no bare icon with nothing next to it.
  it('renders no repo label at all when the run has no repo name', () => {
    renderStrip({ run: makeRun({ repo_name: null }), task: makeTask({ repo_ids: [1, 2] }) });
    expect(screen.queryByTitle(/^Repo:/)).not.toBeInTheDocument();
  });

  // Bug: a lead parked at a repository block (its children running the block
  // itself) showed the block's first stage title and model as if an agent
  // were actually running against the lead. run.parked is what the board
  // payload computes this from (services/runner/state.ts's isParkedLead).
  it('shows "Waiting for the repositories" and no model chip for a parked lead', () => {
    renderStrip({
      run: makeRun({
        scope: 'project',
        repo_id: null,
        repo_name: null,
        parked: true,
        stages: [makeStage({ id: 'scope', title: 'Scope', status: 'done' }), makeStage({ status: 'running' })],
        stage_index: 1,
      }),
    });
    expect(screen.getByText(/Waiting for the repositories/)).toBeInTheDocument();
    expect(screen.queryByTitle('Stage: Implement')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Agent: opus')).not.toBeInTheDocument();
  });

  // Task #122: a question the counter agent is deciding on Autopilot is
  // Friday's for now. The strip shows it, but as Friday's turn - no "Needs
  // you", and none of the answer buttons that read as a summons. View plan
  // stays: reading is not answering. Once the agent parks it, the question is
  // the person's and the strip reads exactly as it always has.
  it('says Friday is deciding, without the answer buttons, while the counter agent holds the question', () => {
    renderStrip({ question: makeQuestion({ deciding: true }) });
    expect(screen.getByText(/Friday is deciding ·/)).toBeInTheDocument();
    expect(screen.queryByText(/Needs you/)).not.toBeInTheDocument();
    expect(screen.getByText('Review the "Plan" stage output.')).toBeInTheDocument();
    expect(screen.getByText('Friday is deciding this on Autopilot.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /View plan/ })).toBeInTheDocument();
    for (const o of ['Approve and continue', 'Request changes (add a note)', 'Abort run']) {
      expect(screen.queryByRole('button', { name: o })).not.toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: 'own words...' })).not.toBeInTheDocument();
  });

  it('summons the person again, with the answer buttons, once the counter agent has parked the question', () => {
    renderStrip({ question: makeQuestion({ deciding: false }) });
    expect(screen.getByText(/Needs you ·/)).toBeInTheDocument();
    expect(screen.queryByText(/Friday is deciding/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve and continue' })).toBeInTheDocument();
  });

  it('keeps the gate actions wired to their handlers', async () => {
    const user = userEvent.setup();
    const { props } = renderStrip({ question: makeQuestion() });

    await user.click(screen.getByRole('button', { name: /View plan/ }));
    expect(props.onOpenPlan).toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Approve and continue' }));
    expect(props.onAnswer).toHaveBeenCalledWith('Approve and continue');

    // Answering must not also open the ticket behind the strip.
    expect(props.onOpen).not.toHaveBeenCalled();
  });
});
