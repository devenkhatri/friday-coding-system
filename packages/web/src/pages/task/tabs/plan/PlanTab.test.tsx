import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TaskDetail } from '../../../../api';
import { makeProjectDetail } from '../../thread/fixtures/project';
import { emptyDetail } from '../../thread/fixtures/shared';
import { waitingOnPlanGate } from '../../thread/fixtures/working';
import { at, makeQuestion } from '../../thread/fixtureRows';
import { anchors, type TabId } from '../types';
import { PlanTab } from './PlanTab';

// The Plan tab: the plan versions this task's Plan stage has written, and (when
// one is still open) the same Approve/Change something/Abort card the Chat tab
// shows (docs/task-tabs-plan.md, "Plan tab"). Reuses the thread fixtures - a
// plan version is a plan gate question either way.

function stubFetch() {
  const calls: { url: string; init: Record<string, unknown> }[] = [];
  const mock = vi.fn(async (url: string, init: any = {}) => {
    calls.push({ url, init });
    const list = /\/(events|messages)$/.test(url);
    return { ok: true, status: 200, json: async () => (list ? [] : {}) } as Response;
  });
  vi.stubGlobal('fetch', mock);
  return calls;
}

function renderTab(
  detail: TaskDetail,
  overrides: { goTo?: (tab: TabId, anchor?: string) => void; anchor?: string | null } = {},
) {
  const goTo = overrides.goTo ?? vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PlanTab
        data={detail}
        project={makeProjectDetail()}
        patch={vi.fn().mockResolvedValue(undefined)}
        start={vi.fn().mockResolvedValue(undefined)}
        starting={false}
        finish={vi.fn().mockResolvedValue(undefined)}
        onOpenTask={vi.fn()}
        onNewSubtask={vi.fn()}
        onFollowUp={vi.fn()}
        goTo={goTo}
        anchor={overrides.anchor ?? null}
      />
    </QueryClientProvider>,
  );
  return { goTo };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the Plan tab', () => {
  it('shows an empty state before any plan exists', () => {
    stubFetch();
    renderTab(emptyDetail());

    expect(screen.getByText('No plan yet')).toBeInTheDocument();
    expect(screen.getByText(/The Plan step writes it/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Looks good, go ahead/ })).not.toBeInTheDocument();
  });

  it('opens on the newest version, with the overview a non-technical reviewer can approve from', () => {
    stubFetch();
    renderTab(waitingOnPlanGate());

    expect(screen.getByText('Add CSV export to the reports page')).toBeInTheDocument();
    expect(screen.getByText('Key decisions')).toBeInTheDocument();
  });

  it('lists every version and switches the reader between them on a click', async () => {
    const user = userEvent.setup();
    stubFetch();
    const detail = waitingOnPlanGate();
    detail.questions = [
      makeQuestion({ id: 8, run_id: 100, stage_id: 'plan', full_text: 'The first plan', answer: 'Request changes' }),
      makeQuestion({ id: 10, run_id: 100, stage_id: 'plan', full_text: 'The second plan', created_at: at(120) }),
    ];
    renderTab(detail);

    expect(screen.getByText('The second plan')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Version 1/ }));
    expect(screen.getAllByText('The first plan').length).toBeGreaterThan(0);
  });

  it('toggles between the overview and the full Markdown', async () => {
    const user = userEvent.setup();
    stubFetch();
    renderTab(waitingOnPlanGate());

    expect(screen.getByText('Key decisions')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show full plan' }));
    expect(screen.getByRole('heading', { name: 'Files' })).toBeInTheDocument();
    expect(screen.queryByText('Key decisions')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Show me overview' }));
    expect(screen.getByText('Key decisions')).toBeInTheDocument();
  });

  it('approves the open gate in one click', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    renderTab(waitingOnPlanGate());

    await user.click(screen.getByRole('button', { name: /Looks good, go ahead/ }));

    await waitFor(() => expect(calls.some(c => c.url === '/api/questions/10/answer')).toBe(true));
    const answer = calls.find(c => c.url === '/api/questions/10/answer');
    expect(answer?.init.method).toBe('POST');
    expect(JSON.parse(String(answer?.init.body))).toEqual({ answer: 'Approve and continue' });
  });

  it('sends "Change something" to the Chat tab rather than opening an editor', async () => {
    const user = userEvent.setup();
    stubFetch();
    const { goTo } = renderTab(waitingOnPlanGate());

    await user.click(screen.getByRole('button', { name: 'Change something' }));
    expect(goTo).toHaveBeenCalledWith('chat');
  });

  it('stops the run from the gate card, after a confirm', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderTab(waitingOnPlanGate());

    await user.click(screen.getByRole('button', { name: /Stop here/ }));

    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('The run ends now.'));
    await waitFor(() => expect(calls.some(c => c.url === '/api/questions/10/answer')).toBe(true));
    const answer = calls.find(c => c.url === '/api/questions/10/answer');
    expect(JSON.parse(String(answer?.init.body))).toEqual({ answer: 'Abort run' });
  });

  it('has no gate card once the version is answered, and freezes editing', () => {
    stubFetch();
    const detail = waitingOnPlanGate();
    detail.questions[0].answer = 'Approve and continue';
    detail.questions[0].answered_at = at(70);
    renderTab(detail);

    expect(screen.queryByRole('button', { name: /Looks good, go ahead/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Edit/ })).not.toBeInTheDocument();
  });

  it('edits the plan Markdown and saves through the questions endpoint', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    renderTab(waitingOnPlanGate());

    await user.click(screen.getByRole('button', { name: /Edit/ }));
    const box = screen.getByRole('textbox', { name: 'Plan Markdown source' });
    expect(screen.getByRole('button', { name: 'Save plan' })).toBeDisabled();
    await user.clear(box);
    await user.type(box, '# Revised');
    await user.click(screen.getByRole('button', { name: 'Save plan' }));

    await waitFor(() => expect(calls.some(c => c.url === '/api/questions/10')).toBe(true));
    const save = calls.find(c => c.url === '/api/questions/10');
    expect(save?.init.method).toBe('PATCH');
    expect(JSON.parse(String(save?.init.body))).toEqual({ full_text: '# Revised' });
  });

  it('shows the plan questions with the recommendation already made', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    renderTab(waitingOnPlanGate());

    expect(screen.getByText('Should the export include archived reports?')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Yes, include them/ }));
    await waitFor(() => expect(calls.some(c => c.url === '/api/questions/10/plan-answers')).toBe(true));
  });

  it('selects the version an anchor names, and scrolls to it once', () => {
    stubFetch();
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.getAttribute('data-anchor') ?? '');
    };
    const detail = waitingOnPlanGate();
    detail.questions = [
      makeQuestion({ id: 8, run_id: 100, stage_id: 'plan', full_text: 'The first plan', answer: 'Request changes' }),
      makeQuestion({ id: 10, run_id: 100, stage_id: 'plan', full_text: 'The second plan', created_at: at(120) }),
    ];
    renderTab(detail, { anchor: anchors.plan(8) });

    expect(screen.getAllByText('The first plan').length).toBeGreaterThan(0);
    expect(scrolled).toContain(anchors.plan(8));
  });

  it("reads an older gate with no plan text as the summary it is, with the runner's own framing dropped", () => {
    stubFetch();
    const detail = waitingOnPlanGate();
    detail.questions[0].full_text = null;
    detail.questions[0].question = 'Review the "Plan" stage output. Planned a CSV export next to Print.';
    renderTab(detail);

    expect(screen.getByText('Planned a CSV export next to Print.')).toBeInTheDocument();
    expect(screen.queryByText(/stage output/)).not.toBeInTheDocument();
  });
});
