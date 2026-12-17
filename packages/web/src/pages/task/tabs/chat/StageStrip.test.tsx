import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Run, StageState } from '../../../../api';
import { makeRun, makeStage } from '../../thread/fixtureRows';
import { StageStrip } from './StageStrip';

// StageStrip is a controlled pair of pickers - which run, which stage - so
// every test drives it through a small stateful harness the way the page
// itself would, rather than asserting on a component that manages no state of
// its own.

function Harness({
  runs,
  stages,
  initialRunId,
  initialStageId,
  onSelectRun,
  onSelectStage,
}: {
  runs: Run[];
  stages: StageState[];
  initialRunId: number;
  initialStageId: string;
  onSelectRun?: (id: number) => void;
  onSelectStage?: (id: string) => void;
}) {
  const [runId, setRunId] = useState(initialRunId);
  const [stageId, setStageId] = useState(initialStageId);
  return (
    <StageStrip
      runs={runs}
      selectedRunId={runId}
      onSelectRun={id => {
        setRunId(id);
        onSelectRun?.(id);
      }}
      stages={stages}
      selectedStageId={stageId}
      onSelectStage={id => {
        setStageId(id);
        onSelectStage?.(id);
      }}
    />
  );
}

afterEach(() => {
  cleanup();
});

const STAGES: StageState[] = [
  makeStage({ id: 'plan', title: 'Plan', status: 'done' }),
  makeStage({ id: 'implement', title: 'Implement', status: 'running' }),
  makeStage({ id: 'test', title: 'Test', status: 'pending' }),
];

const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(name) });

describe('StageStrip - the tabs', () => {
  it('renders one tab per stage, with the right dot for each status', () => {
    const stages = [
      makeStage({ id: 'plan', title: 'Plan', status: 'done' }),
      makeStage({ id: 'implement', title: 'Implement', status: 'running' }),
      makeStage({ id: 'test', title: 'Test', status: 'pending' }),
      makeStage({ id: 'stopped-stage', title: 'Deploy', status: 'stopped' }),
      makeStage({ id: 'skipped-stage', title: 'Notify', status: 'skipped' }),
    ];
    render(<Harness runs={[makeRun()]} stages={stages} initialRunId={100} initialStageId="plan" />);

    expect(screen.getAllByRole('tab')).toHaveLength(5);

    // Done: a tick, not a dot.
    expect(tab('Plan').querySelector('svg')).not.toBeNull();
    expect(tab('Plan').querySelector('.rounded-full')).toBeNull();

    // Running: a pulsing dot.
    const runningDot = tab('Implement').querySelector('.rounded-full');
    expect(runningDot).toHaveClass('pulse-dot');

    // Pending: a plain dot, no pulse.
    const pendingDot = tab('Test').querySelector('.rounded-full');
    expect(pendingDot).not.toHaveClass('pulse-dot');

    // Stopped: the warning colour, and distinct from pending's muted grey.
    const stoppedDot = tab('Deploy').querySelector('.rounded-full');
    expect(stoppedDot).toHaveStyle({ backgroundColor: 'var(--yellow)' });

    // Skipped: muted, with a strikethrough title.
    expect(tab('Notify')).toHaveTextContent('Notify');
    const skippedTitle = within(tab('Notify')).getByText('Notify');
    expect(skippedTitle).toHaveClass('line-through');
  });

  it('marks the selected tab aria-selected', () => {
    render(<Harness runs={[makeRun()]} stages={STAGES} initialRunId={100} initialStageId="implement" />);

    expect(tab('Implement')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Plan')).toHaveAttribute('aria-selected', 'false');
    expect(tab('Test')).toHaveAttribute('aria-selected', 'false');
  });

  it('calls onSelectStage when a tab is clicked', async () => {
    const user = userEvent.setup();
    const onSelectStage = vi.fn();
    render(
      <Harness
        runs={[makeRun()]}
        stages={STAGES}
        initialRunId={100}
        initialStageId="plan"
        onSelectStage={onSelectStage}
      />,
    );

    await user.click(tab('Test'));

    expect(onSelectStage).toHaveBeenCalledWith('test');
    expect(tab('Test')).toHaveAttribute('aria-selected', 'true');
  });

  it('moves the selection with the arrow keys', async () => {
    const user = userEvent.setup();
    const onSelectStage = vi.fn();
    render(
      <Harness
        runs={[makeRun()]}
        stages={STAGES}
        initialRunId={100}
        initialStageId="plan"
        onSelectStage={onSelectStage}
      />,
    );

    await user.click(tab('Plan'));
    await user.keyboard('{ArrowRight}');

    expect(onSelectStage).toHaveBeenCalledWith('implement');
    expect(tab('Implement')).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowLeft}');

    expect(onSelectStage).toHaveBeenLastCalledWith('plan');
    expect(tab('Plan')).toHaveAttribute('aria-selected', 'true');
  });

  it("puts the open stage's controls on the same row, outside the tablist", () => {
    render(
      <StageStrip
        runs={[makeRun()]}
        selectedRunId={100}
        onSelectRun={() => {}}
        stages={STAGES}
        selectedStageId="plan"
        onSelectStage={() => {}}
        trailing={<button type="button">Rerun</button>}
      />,
    );

    const rerun = screen.getByRole('button', { name: 'Rerun' });
    expect(screen.getByRole('tablist')).not.toContainElement(rerun);
    expect(screen.getByRole('tablist').parentElement).toContainElement(rerun);
  });

  it('is a tablist of tabs', () => {
    render(<Harness runs={[makeRun()]} stages={STAGES} initialRunId={100} initialStageId="plan" />);

    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(3);
  });
});

describe('StageStrip - the run picker', () => {
  it('is absent with one run', () => {
    render(<Harness runs={[makeRun({ id: 100 })]} stages={STAGES} initialRunId={100} initialStageId="plan" />);

    expect(screen.queryByRole('combobox', { name: 'Run' })).not.toBeInTheDocument();
  });

  it('is present with two runs, newest first, and changing it calls onSelectRun', async () => {
    const user = userEvent.setup();
    const onSelectRun = vi.fn();
    // Newest first, as StageStrip's `runs` prop is documented to arrive - the
    // component trusts the order it is given rather than re-sorting.
    const runs = [
      makeRun({ id: 101, run_number: 2, workflow_name: 'Fix' }),
      makeRun({ id: 100, run_number: 1, workflow_name: 'Feature' }),
    ];
    render(<Harness runs={runs} stages={STAGES} initialRunId={101} initialStageId="plan" onSelectRun={onSelectRun} />);

    const select = screen.getByRole('combobox', { name: 'Run' });
    expect(select).toHaveValue('101');
    const options = within(select).getAllByRole('option');
    expect(options.map(o => o.textContent)).toEqual(['#2 · Fix', '#1 · Feature']);

    await user.selectOptions(select, '100');

    expect(onSelectRun).toHaveBeenCalledWith(100);
  });
});

describe('StageStrip - narrow widths', () => {
  it('scrolls the open stage into view when it starts off screen', () => {
    const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const rect = (left: number, right: number) => ({
        left,
        right,
        top: 0,
        bottom: 0,
        width: right - left,
        height: 0,
      });
      if (this.getAttribute('role') === 'tablist') return rect(0, 300) as DOMRect;
      if (this.id === 'chat-stage-tab-test') return rect(380, 460) as DOMRect;
      return rect(0, 80) as DOMRect;
    });
    render(<Harness runs={[makeRun()]} stages={STAGES} initialRunId={100} initialStageId="test" />);
    expect(screen.getByRole('tablist', { name: 'Stages' }).scrollLeft).toBe(160);
    spy.mockRestore();
  });
});
