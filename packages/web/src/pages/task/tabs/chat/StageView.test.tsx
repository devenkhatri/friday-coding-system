import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TaskDetail } from '../../../../api';
import { at, makeAttachment, makeEvidenceSet, makeStage } from '../../thread/fixtureRows';
import { waitingOnAgentQuestion, waitingOnPlanGate } from '../../thread/fixtures/working';
import { StageView } from './StageView';

// Which stage the Chat tab opens on. A finished stage whose gate still waits
// on the reader holds the card they have to act on, so the tab opens there
// rather than on the empty, pending stage after it.

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const list = /\/(events|messages)$/.test(url);
      return { ok: true, status: 200, json: async () => (list ? [] : {}) } as Response;
    }),
  );
}

// The plan gate fixture, with a stage still to come after the plan.
function gateBeforePendingStage(): TaskDetail {
  const detail = waitingOnPlanGate();
  const run = detail.runs[0];
  run.stages = [...run.stages, makeStage({ id: 'build', title: 'Build', status: 'pending', started_at: at(70) })];
  return detail;
}

function renderView(data: TaskDetail) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <StageView data={data} finish={vi.fn()} goTo={vi.fn()} onFollowUp={vi.fn()} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('StageView open questions', () => {
  it('draws the agent question as a card the person can answer', () => {
    stubFetch();
    const detail = waitingOnAgentQuestion();
    renderView(detail);
    const question = detail.questions.find(q => q.answer == null)!;
    expect(screen.getByText(question.question)).toBeInTheDocument();
  });
});

describe('StageView cut on a video task', () => {
  function withCut(target: 'code' | 'video'): TaskDetail {
    const detail = waitingOnPlanGate({ target });
    const run = detail.runs[0];
    detail.attachments = [
      makeAttachment({
        id: 30,
        kind: 'evidence',
        run_id: run.id,
        stage_id: 'plan',
        set_id: 5,
        media_type: 'video/mp4',
      }),
    ];
    detail.evidence_sets = [makeEvidenceSet({ id: 5, run_id: run.id, stage_id: 'plan', video_attachment_id: 30 })];
    return detail;
  }

  it('ends the stage chat with the player above the gate card', () => {
    stubFetch();
    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <StageView data={withCut('video')} finish={vi.fn()} goTo={vi.fn()} onFollowUp={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(container.querySelector('video')).not.toBeNull();
  });

  it('leaves a code task chat without it', () => {
    stubFetch();
    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <StageView data={withCut('code')} finish={vi.fn()} goTo={vi.fn()} onFollowUp={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(container.querySelector('video')).toBeNull();
  });
});

describe('StageView box on a finished task', () => {
  function finished(target: 'code' | 'video'): TaskDetail {
    const detail = gateBeforePendingStage();
    detail.questions = [];
    detail.activeRun = null;
    detail.target = target;
    detail.task = { ...detail.task, status: 'done' };
    detail.runs[0].status = 'done';
    return detail;
  }

  it('draws no box on a finished code task', () => {
    stubFetch();
    renderView(finished('code'));
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('draws the follow-up composer on a finished video, so a change can be filed from the box', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const body = url.endsWith('/composer')
          ? {
              action: 'change',
              label: 'Ask for the change',
              helper: 'A new cut on the same branch. Re-rendered once the change lands.',
              target: 'video',
              can_ask: true,
            }
          : /\/(events|messages)$/.test(url)
            ? []
            : {};
        return { ok: true, status: 200, json: async () => body } as Response;
      }),
    );
    renderView(finished('video'));
    expect(await screen.findByPlaceholderText('What should be different?')).toBeInTheDocument();
    expect(await screen.findByText(/Re-rendered once the change lands/)).toBeInTheDocument();
  });
});

describe('StageView default stage', () => {
  it('opens on the finished stage that holds a waiting gate, not the pending one after it', () => {
    stubFetch();
    renderView(gateBeforePendingStage());

    expect(screen.getByRole('tab', { name: /Plan/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /Build/ })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('button', { name: /Looks good, go ahead/ })).toBeInTheDocument();
  });

  it('opens on the next pending stage when no gate is waiting', () => {
    stubFetch();
    const detail = gateBeforePendingStage();
    detail.questions = [];
    renderView(detail);

    expect(screen.getByRole('tab', { name: /Build/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('lets the reader pick another stage by hand', async () => {
    stubFetch();
    const user = userEvent.setup();
    renderView(gateBeforePendingStage());

    await user.click(screen.getByRole('tab', { name: /Build/ }));

    expect(screen.getByRole('tab', { name: /Build/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /Plan/ })).toHaveAttribute('aria-selected', 'false');
  });
});
