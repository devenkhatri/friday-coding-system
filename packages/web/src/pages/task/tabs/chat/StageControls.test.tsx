import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast as sonnerToast } from 'sonner';
import type { Run, StageState } from '../../../../api';
import { makeRun, makeStage } from '../../thread/fixtureRows';
import { StageControls } from './StageControls';

// One button per action that applies to the selected stage
// (docs/task-chat-plan.md, "The stage controls"). Every test mocks `fetch`
// the way TaskComposer.test.tsx does and reads the request straight off it,
// so a wrong path or body fails the test rather than a mocked `api` module
// papering over it, and sonner the way StageBox.test.tsx does, since a real
// toast needs the module mocked rather than a <ToastProvider> mounted just to
// read a portal.

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  Toaster: () => null,
}));

function installFetchMock(ok = true) {
  const fetchMock = vi.fn(async (_url: string, _init: any = {}) => {
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (!ok) return json({ error: 'Friday could not do that' }, 400);
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function postedTo(fetchMock: ReturnType<typeof installFetchMock>) {
  return fetchMock.mock.calls.filter(c => (c[1]?.method ?? 'GET') === 'POST').map(c => [c[0], c[1]?.body]);
}

function renderControls(run: Run, stage: StageState, opts: { ok?: boolean; onActed?: () => void } = {}) {
  const fetchMock = installFetchMock(opts.ok ?? true);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <StageControls run={run} stage={stage} onActed={opts.onActed} />
    </QueryClientProvider>,
  );
  return { fetchMock };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(sonnerToast).mockClear();
});

const buttonNames = () => screen.queryAllByRole('button').map(b => b.textContent);

describe('StageControls - which buttons show', () => {
  // The header's own Stop cancels the whole run a few pixels away, so this one
  // has to say which Stop it is.
  it('shows only "Stop stage" and Skip while the stage is running', () => {
    const run = makeRun({ id: 100, status: 'running', stages: [makeStage({ id: 'implement', status: 'running' })] });
    renderControls(run, run.stages[0]);

    expect(buttonNames()).toEqual([expect.stringContaining('Stop stage'), expect.stringContaining('Skip')]);
    expect(screen.getByRole('button', { name: 'Stop stage' })).toBeInTheDocument();
  });

  it('shows only Skip while the stage is pending', () => {
    const run = makeRun({ id: 100, status: 'running' });
    const stage = makeStage({ id: 'implement', status: 'pending' });
    renderControls(run, stage);

    expect(buttonNames()).toEqual([expect.stringContaining('Skip')]);
  });

  // A stop parks its run as 'waiting' rather than ending it, and the server
  // takes a rerun of the run it is itself the active one for as long as no
  // stage is in flight (runner/lifecycle.ts's rerunFromStage) - so Stop then
  // Rerun, the whole reason to stop a stage, has to be offered.
  it('offers Rerun on a stopped stage of a parked run', () => {
    const run = makeRun({ id: 100, status: 'waiting', stages: [makeStage({ id: 'implement', status: 'stopped' })] });
    renderControls(run, run.stages[0]);

    expect(buttonNames()).toEqual([
      expect.stringContaining('Skip'),
      expect.stringContaining('Resume'),
      expect.stringContaining('Rerun'),
    ]);
  });

  it('withholds Rerun while another stage of the run is still running', () => {
    const run = makeRun({
      id: 100,
      status: 'running',
      stages: [makeStage({ id: 'implement', status: 'stopped' }), makeStage({ id: 'verify', status: 'running' })],
    });
    renderControls(run, run.stages[0]);

    expect(buttonNames()).toEqual([expect.stringContaining('Skip'), expect.stringContaining('Resume')]);
  });

  it('adds Rerun once the run itself is no longer running, for a stopped stage', () => {
    const run = makeRun({ id: 100, status: 'failed' });
    const stage = makeStage({ id: 'implement', status: 'stopped' });
    renderControls(run, stage);

    expect(buttonNames()).toEqual([
      expect.stringContaining('Skip'),
      expect.stringContaining('Resume'),
      expect.stringContaining('Rerun'),
    ]);
  });

  it('shows only Rerun for a done stage on a finished run', () => {
    const run = makeRun({ id: 100, status: 'done' });
    const stage = makeStage({ id: 'implement', status: 'done' });
    renderControls(run, stage);

    expect(buttonNames()).toEqual([expect.stringContaining('Rerun')]);
  });

  it('shows only Rerun for a failed stage', () => {
    const run = makeRun({ id: 100, status: 'failed' });
    const stage = makeStage({ id: 'implement', status: 'failed' });
    renderControls(run, stage);

    expect(buttonNames()).toEqual([expect.stringContaining('Rerun')]);
  });

  it('shows only Rerun for a skipped stage', () => {
    const run = makeRun({ id: 100, status: 'done' });
    const stage = makeStage({ id: 'implement', status: 'skipped' });
    renderControls(run, stage);

    expect(buttonNames()).toEqual([expect.stringContaining('Rerun')]);
  });

  it('is absent while nothing applies to the stage and a later stage is in flight', () => {
    const run = makeRun({
      id: 100,
      status: 'running',
      stages: [makeStage({ id: 'implement', status: 'done' }), makeStage({ id: 'verify', status: 'running' })],
    });
    const stage = run.stages[0];
    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <StageControls run={run} stage={stage} />
      </QueryClientProvider>,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it('withholds Rerun on a done stage while a later stage is in flight', () => {
    const run = makeRun({
      id: 100,
      status: 'running',
      stages: [makeStage({ id: 'plan', status: 'done' }), makeStage({ id: 'implement', status: 'running' })],
    });
    renderControls(run, run.stages[0]);

    expect(screen.queryByRole('button', { name: /Rerun/ })).not.toBeInTheDocument();
  });

  // A lead run's stages are run by its children, not by it: lead.ts marks every
  // stage of a repository block 'running' on the lead while the children hold
  // the worktrees, so Stop, Skip and Resume there would kill nothing and park a
  // lead whose children carry on regardless (the server refuses them too).
  it('offers a lead run only Rerun, never the three stage controls', () => {
    const run = makeRun({
      id: 100,
      scope: 'project',
      status: 'running',
      stages: [makeStage({ id: 'implement', status: 'stopped' })],
    });
    renderControls(run, run.stages[0]);

    expect(buttonNames()).toEqual([expect.stringContaining('Rerun')]);
  });

  it('renders nothing for a lead run whose stage is still running', () => {
    const run = makeRun({
      id: 100,
      scope: 'project',
      status: 'running',
      stages: [makeStage({ id: 'implement', status: 'running' })],
    });
    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <StageControls run={run} stage={run.stages[0]} />
      </QueryClientProvider>,
    );

    expect(container).toBeEmptyDOMElement();
  });
});

describe('StageControls - taking an action', () => {
  it('stops a running stage', async () => {
    const user = userEvent.setup();
    const onActed = vi.fn();
    const run = makeRun({ id: 100, status: 'running' });
    const stage = makeStage({ id: 'implement', status: 'running' });
    const { fetchMock } = renderControls(run, stage, { onActed });

    await user.click(screen.getByRole('button', { name: 'Stop stage' }));

    await waitFor(() => expect(onActed).toHaveBeenCalled());
    expect(postedTo(fetchMock)).toEqual([['/api/runs/100/stages/implement/stop', '{}']]);
  });

  it('skips a pending stage with no confirmation', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, 'confirm');
    const onActed = vi.fn();
    const run = makeRun({ id: 100, status: 'running' });
    const stage = makeStage({ id: 'test', status: 'pending' });
    const { fetchMock } = renderControls(run, stage, { onActed });

    await user.click(screen.getByRole('button', { name: /Skip/ }));

    await waitFor(() => expect(onActed).toHaveBeenCalled());
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(postedTo(fetchMock)).toEqual([['/api/runs/100/stages/test/skip', '{}']]);
  });

  it('confirms before skipping a running stage, and does nothing on cancel', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const onActed = vi.fn();
    const run = makeRun({ id: 100, status: 'running' });
    const stage = makeStage({ id: 'implement', status: 'running' });
    const { fetchMock } = renderControls(run, stage, { onActed });

    await user.click(screen.getByRole('button', { name: /Skip/ }));

    expect(onActed).not.toHaveBeenCalled();
    expect(postedTo(fetchMock)).toEqual([]);
  });

  it('skips a running stage once the confirmation is accepted', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onActed = vi.fn();
    const run = makeRun({ id: 100, status: 'running' });
    const stage = makeStage({ id: 'implement', status: 'running' });
    const { fetchMock } = renderControls(run, stage, { onActed });

    await user.click(screen.getByRole('button', { name: /Skip/ }));

    await waitFor(() => expect(onActed).toHaveBeenCalled());
    expect(postedTo(fetchMock)).toEqual([['/api/runs/100/stages/implement/skip', '{}']]);
  });

  it('resumes a stopped stage', async () => {
    const user = userEvent.setup();
    const onActed = vi.fn();
    const run = makeRun({ id: 100, status: 'waiting' });
    const stage = makeStage({ id: 'implement', status: 'stopped' });
    const { fetchMock } = renderControls(run, stage, { onActed });

    await user.click(screen.getByRole('button', { name: /Resume/ }));

    await waitFor(() => expect(onActed).toHaveBeenCalled());
    expect(postedTo(fetchMock)).toEqual([['/api/runs/100/stages/implement/resume', '{}']]);
  });

  it('names the stages that will be redone, and reruns once accepted, sending the same request the Runs tab sends', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onActed = vi.fn();
    const run = makeRun({
      id: 100,
      status: 'done',
      stages: [
        makeStage({ id: 'plan', title: 'Plan', status: 'done' }),
        makeStage({ id: 'implement', title: 'Implement', status: 'done' }),
        makeStage({ id: 'test', title: 'Test', status: 'failed' }),
      ],
    });
    const stage = run.stages[1];
    const { fetchMock } = renderControls(run, stage, { onActed });

    await user.click(screen.getByRole('button', { name: /Rerun/ }));

    expect(confirmSpy).toHaveBeenCalledWith(
      'Implement will run again, and so will Test, because their results were built on it.\n\n' +
        'Work from earlier stages is kept, on the same branch.',
    );
    await waitFor(() => expect(onActed).toHaveBeenCalled());
    expect(postedTo(fetchMock)).toEqual([['/api/runs/100/rerun-from', JSON.stringify({ stage_index: 1 })]]);
  });

  it('reruns nothing when the confirmation is declined', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const onActed = vi.fn();
    const run = makeRun({
      id: 100,
      status: 'done',
      stages: [
        makeStage({ id: 'plan', title: 'Plan', status: 'done' }),
        makeStage({ id: 'implement', title: 'Implement', status: 'done' }),
        makeStage({ id: 'test', title: 'Test', status: 'failed' }),
      ],
    });
    const stage = run.stages[1];
    const { fetchMock } = renderControls(run, stage, { onActed });

    await user.click(screen.getByRole('button', { name: /Rerun/ }));

    expect(onActed).not.toHaveBeenCalled();
    expect(postedTo(fetchMock)).toEqual([]);
  });

  it('toasts and does not call onActed when the request fails', async () => {
    const user = userEvent.setup();
    const onActed = vi.fn();
    const run = makeRun({ id: 100, status: 'running' });
    const stage = makeStage({ id: 'implement', status: 'running' });
    renderControls(run, stage, { ok: false, onActed });

    await user.click(screen.getByRole('button', { name: 'Stop stage' }));

    await waitFor(() => expect(sonnerToast.error).toHaveBeenCalledWith('Friday could not do that', expect.anything()));
    expect(onActed).not.toHaveBeenCalled();
  });
});
