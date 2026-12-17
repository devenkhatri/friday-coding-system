import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { makeProjectDetail, notStarted } from '../thread/fixtures';
import { makeTask } from '../thread/fixtureRows';
import { PropertiesRail } from './PropertiesRail';

// The rail's Workflow picker: "Dynamic (no workflow)" alongside the project's
// real workflows, wired to workflow_id like every other field on the rail. null
// now means Dynamic (no predefined stage sequence), never "the project's
// default workflow" - see services/dynamicWorkflow.ts on the server.

function renderRail(overrides: Parameters<typeof makeTask>[0] = {}) {
  const patch = vi.fn<(body: Record<string, unknown>) => Promise<void>>().mockResolvedValue(undefined);
  render(
    <PropertiesRail
      data={notStarted({ task: makeTask(overrides) })}
      project={makeProjectDetail({ workflows: [{ id: 1, name: 'Feature', description: '', source: 'builtin' }] })}
      patch={patch}
      start={vi.fn().mockResolvedValue(undefined)}
      starting={false}
      finish={vi.fn().mockResolvedValue(undefined)}
    />,
  );
  return { patch };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PropertiesRail - Workflow', () => {
  it('shows Dynamic (no workflow) selected when the task has no workflow_id', () => {
    renderRail({ workflow_id: null });
    expect(screen.getByRole('combobox', { name: 'Workflow' })).toHaveTextContent('Dynamic (no workflow)');
  });

  it('shows the real workflow selected when the task has one', () => {
    renderRail({ workflow_id: 1 });
    expect(screen.getByRole('combobox', { name: 'Workflow' })).toHaveTextContent('Feature');
  });

  it('patches workflow_id to null, not a string, when Dynamic is chosen', async () => {
    const user = userEvent.setup();
    const { patch } = renderRail({ workflow_id: 1 });

    await user.click(screen.getByRole('combobox', { name: 'Workflow' }));
    await user.click(await screen.findByRole('option', { name: 'Dynamic (no workflow)' }));

    expect(patch).toHaveBeenCalledWith({ workflow_id: null });
  });

  it('patches workflow_id to a number, not the raw select string, when a real workflow is chosen', async () => {
    const user = userEvent.setup();
    const { patch } = renderRail({ workflow_id: null });

    await user.click(screen.getByRole('combobox', { name: 'Workflow' }));
    await user.click(await screen.findByRole('option', { name: 'Feature' }));

    expect(patch).toHaveBeenCalledWith({ workflow_id: 1 });
  });
});

// The effort level chip (docs/workflow-simplification-plan.md, Phase 3): how
// much thinking the task is worth, editable on every task. A change reaches the
// next stage to start, never the one already running.
describe('PropertiesRail - Effort', () => {
  it("shows the task's current level as the pressed chip", () => {
    renderRail({ effort_level: 'deep' });
    expect(screen.getByRole('button', { name: 'deep' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'standard' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('patches effort_level when another chip is pressed', async () => {
    const user = userEvent.setup();
    const { patch } = renderRail({ effort_level: 'standard' });

    await user.click(screen.getByRole('button', { name: 'light' }));

    expect(patch).toHaveBeenCalledWith({ effort_level: 'light' });
  });
});

// The Autopilot setting (task #122): a person takes a running task back by
// hand, hands one over, or lets its feature and project decide, from the rail.
// Safe to flip mid-run, so it is always there.
const chip = (name: 'Follow' | 'On' | 'Off') =>
  within(screen.getByRole('group', { name: 'Autopilot' })).getByRole('button', { name });

describe('PropertiesRail - Autopilot', () => {
  it("shows the task's own setting as the pressed chip", () => {
    renderRail({ autopilot: true });
    expect(chip('On')).toHaveAttribute('aria-pressed', 'true');
    expect(chip('Off')).toHaveAttribute('aria-pressed', 'false');
    expect(chip('Follow')).toHaveAttribute('aria-pressed', 'false');
    // The Prop heading names the property; the chips do not repeat it.
    expect(screen.getAllByText(/^Autopilot$/)).toHaveLength(1);
  });

  it('patches all three values: on, off and back to following', async () => {
    const user = userEvent.setup();
    const { patch } = renderRail({ autopilot: null });

    expect(chip('Follow')).toHaveAttribute('aria-pressed', 'true');
    await user.click(chip('On'));
    expect(patch).toHaveBeenLastCalledWith({ autopilot: true });
    await user.click(chip('Off'));
    expect(patch).toHaveBeenLastCalledWith({ autopilot: false });
    await user.click(chip('Follow'));
    expect(patch).toHaveBeenLastCalledWith({ autopilot: null });
  });

  it('says which level is driving a task that follows', () => {
    renderRail({ autopilot: null, driving: true, driving_by: 'project' });
    expect(screen.getByText('Following the project: Autopilot is driving this task.')).toBeInTheDocument();
    expect(screen.getByText(/Autopilot · project/)).toBeInTheDocument();
  });

  it('shows no badge, and says so, for a task that follows and is not driven', () => {
    renderRail({ autopilot: null, driving: false, driving_by: null });
    expect(screen.queryByText(/Autopilot ·/)).not.toBeInTheDocument();
    expect(screen.getByText(/Following the feature or project: Autopilot is off/)).toBeInTheDocument();
  });

  it('badges an explicit on as set on the task itself', () => {
    renderRail({ autopilot: true, driving: true, driving_by: 'task' });
    expect(screen.getByText(/Autopilot · task/)).toBeInTheDocument();
  });
});

describe('PropertiesRail - a video task', () => {
  function renderVideoRail(status: string) {
    render(
      <PropertiesRail
        data={notStarted({ task: makeTask({ status, workflow_id: 1 }), target: 'video' })}
        project={makeProjectDetail({ workflows: [{ id: 1, name: 'Video', description: '', source: 'builtin' }] })}
        patch={vi.fn().mockResolvedValue(undefined)}
        start={vi.fn().mockResolvedValue(undefined)}
        starting={false}
        finish={vi.fn().mockResolvedValue(undefined)}
      />,
    );
  }

  it('hides the Autopilot switch and the repositories, and words Effort for a cut', () => {
    renderVideoRail('ready');
    expect(screen.queryByText('Autopilot')).not.toBeInTheDocument();
    expect(screen.queryByText('Repositories')).not.toBeInTheDocument();
    expect(screen.getByText(/An ordinary cut/)).toBeInTheDocument();
    expect(screen.queryByText(/copy change/)).not.toBeInTheDocument();
  });

  it('does not tell a done task to ask in a box it does not have', () => {
    renderVideoRail('done');
    expect(screen.queryByText(/in the box on Chat/)).not.toBeInTheDocument();
    expect(screen.getByText(/new cut/)).toBeInTheDocument();
  });
});

describe('PropertiesRail - a code task', () => {
  it('keeps Autopilot and says a done task is continued by rerunning', () => {
    render(
      <PropertiesRail
        data={notStarted({ task: makeTask({ status: 'done' }) })}
        project={makeProjectDetail()}
        patch={vi.fn().mockResolvedValue(undefined)}
        start={vi.fn().mockResolvedValue(undefined)}
        starting={false}
        finish={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.getByText('Autopilot')).toBeInTheDocument();
    expect(screen.getByText(/takes no messages/)).toBeInTheDocument();
  });
});
