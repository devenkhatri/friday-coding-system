import { afterEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Transcript } from './task/Transcript';
import { TaskComposer } from './task/composer/TaskComposer';
import { emitLive } from '../live';
import type { ComposerState, Run, RunMessage, Task, TaskDetail } from '../api';

// TranscriptLine's 'human' case: a message sent from the composer joins the run's
// own events, in timestamp order, the instant it is sent - before the run has
// acknowledged it - then gains its tick once delivery lands. An interrupt also
// carries its own note line.

function makeTask(over: Partial<Task> = {}): Task {
  return {
    effort_level: 'standard',
    autopilot: false,
    id: 12,
    project_id: 1,
    parent_id: null,
    title: 'Expense module',
    description: 'spec',
    status: 'running',
    priority: 'P2',
    assignee_id: null,
    workflow_id: 1,
    repo_ids: [1],
    due_date: null,
    position: 0,
    label_ids: [],
    created_at: '',
    updated_at: null,
    ...over,
  };
}

function makeRun(over: Partial<Run> = {}): Run {
  return {
    id: 5,
    run_number: 1,
    task_id: 12,
    project_id: 1,
    repo_id: 1,
    workflow_id: 1,
    workflow_name: 'Feature',
    status: 'running',
    stage_index: 1,
    stages: [],
    branch: 'friday/12',
    worktree: '/tmp/wt',
    base_branch: 'main',
    pr_url: null,
    cost_usd: 0,
    error: null,
    started_at: '',
    finished_at: null,
    input: null,
    context_chars: 0,
    scope: 'repo',
    workspace: null,
    ...over,
  };
}

function makeData(activeRun: Run | null): TaskDetail {
  return {
    task: makeTask(),
    parent: null,
    subtasks: [],
    comments: [],
    questions: [],
    activity: [],
    runs: activeRun ? [activeRun] : [],
    followups: [],
    updates: [],
    activeRun,
    blockers: [],
    blocking: [],
    target: 'code',
  };
}

// What the box's own GET /composer would say for a live, reachable agent - the
// state that puts messages typed here on the run's transcript within seconds.
const COMPOSER_STATE: ComposerState = {
  action: 'message',
  label: 'Send',
  helper: 'Reaches the agent working on this task within seconds.',
  question_id: null,
  run_id: 5,
  can_interrupt: true,
  can_replan: false,
  reverify: false,
  can_ask: true,
  target: 'code',
};

function install(opts: { events?: any[]; messages?: RunMessage[] } = {}) {
  const events = opts.events ?? [];
  let messages = opts.messages ?? [];
  const fetchMock = vi.fn(async (url: string, init: any = {}) => {
    const method = init.method ?? 'GET';
    const json = (d: unknown) => ({ ok: true, status: 200, json: async () => d }) as Response;
    if (url === '/api/tasks/12/composer') return json(COMPOSER_STATE);
    if (url === '/api/tasks/12/say' && method === 'POST') {
      const body = JSON.parse(init.body);
      const id = messages.length + 1000;
      messages = [
        ...messages,
        {
          id,
          stage_id: 'implement',
          role: 'implementer',
          body: body.text,
          mode: 'now',
          status: 'pending',
          created_at: '2026-01-01T00:00:10.000Z',
          sent_at: null,
          delivered_at: null,
          author_name: 'Ada',
        },
      ];
      return json({
        action: 'message',
        ack: 'Got it, passing this on to the agent.',
        delivered: 'now',
        message_id: id,
      });
    }
    if (url === '/api/runs/5/events') return json(events);
    if (url === '/api/runs/5/messages' && method === 'GET') return json(messages);
    throw new Error(`unhandled ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    fetchMock,
    setMessages: (next: RunMessage[]) => {
      messages = next;
    },
  };
}

// Anything not yet delivered also shows in the composer's own pending list, so a
// message body can appear twice on screen. Scope assertions to the transcript's
// own box (not the whole screen) to tell "in the record" from "waiting to be sent".
function renderTranscript(qc: QueryClient, activeRun: Run = makeRun()) {
  const utils = render(
    <QueryClientProvider client={qc}>
      <Transcript runId={activeRun.id} />
      <TaskComposer detail={makeData(activeRun)} />
    </QueryClientProvider>,
  );
  const transcript = () => within(utils.container.querySelector('.font-mono') as HTMLElement);
  return { ...utils, transcript };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Transcript: messages sent from the composer', () => {
  it('shows a sent message immediately, before delivery, with no tick yet', async () => {
    const user = userEvent.setup();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    install();
    const { transcript } = renderTranscript(qc);

    // The box stays disabled until its own GET /composer resolves, so it never
    // opens typable and then yanks focus by disabling itself underneath a reader.
    const box = await screen.findByLabelText('Talk to this task');
    await waitFor(() => expect(box).toBeEnabled());
    await user.type(box, 'also handle the offline case{Enter}');

    expect(await transcript().findByText(/also handle the offline case/)).toBeInTheDocument();
    expect(transcript().getByText(/Ada:/)).toBeInTheDocument();
    expect(transcript().queryByText('delivered')).not.toBeInTheDocument();
  });

  it('gains a "delivered" tick once the receipt lands', async () => {
    const user = userEvent.setup();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { setMessages } = install();
    const { transcript } = renderTranscript(qc);

    const box = await screen.findByLabelText('Talk to this task');
    await waitFor(() => expect(box).toBeEnabled());
    await user.type(box, 'also handle the offline case{Enter}');
    await transcript().findByText(/also handle the offline case/);
    expect(transcript().queryByText('delivered')).not.toBeInTheDocument();

    // The receipt landing: the server now reports the message as delivered, and
    // whatever triggers a refetch (in the app, a broadcast "state" event) shows up
    // here as an invalidation of the same query the composer already wrote to.
    setMessages([
      {
        id: 1000,
        stage_id: 'implement',
        role: 'implementer',
        body: 'also handle the offline case',
        mode: 'now',
        status: 'delivered',
        created_at: '2026-01-01T00:00:10.000Z',
        sent_at: '2026-01-01T00:00:11.000Z',
        delivered_at: '2026-01-01T00:00:12.000Z',
        author_name: 'Ada',
      },
    ]);
    await qc.invalidateQueries({ queryKey: ['run-messages', 5] });

    await waitFor(() => expect(transcript().getByText('delivered')).toBeInTheDocument());
  });

  it('renders the interrupt note line for a message sent as an interrupt', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    install({
      messages: [
        {
          id: 9,
          stage_id: 'implement',
          role: 'implementer',
          body: 'stop and check the logs first',
          mode: 'interrupt',
          status: 'delivered',
          created_at: '2026-01-01T00:00:00.000Z',
          sent_at: '2026-01-01T00:00:01.000Z',
          delivered_at: '2026-01-01T00:00:02.000Z',
          author_name: 'Ada',
        },
      ],
    });
    const { transcript } = renderTranscript(qc);

    expect(await transcript().findByText(/stop and check the logs first/)).toBeInTheDocument();
    expect(transcript().getByText('Sent as an interrupt.')).toBeInTheDocument();
  });

  // The live instance showed every message sent while Friday works twice: once
  // as "Jwal: text" (built from the messages list) and once as ": text" with no
  // name (the run's own event log carries a 'human' entry for the same message,
  // and the server writes it with a `who` field this shape never declared as
  // `author` - see services/runner/messages.ts's sendToRun). The fix drops the
  // raw event and keeps only the one built from messages, which already knows
  // the real author.
  it('shows a message sent while Friday works once, not once more with no name', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    install({
      events: [
        // The bugged shape the runner actually emits: `who`, not `author`.
        { type: 'human', ts: '2026-01-01T00:00:00.000Z', who: 'Jwal', text: 'Please answer me right now', mode: 'now' },
      ],
      messages: [
        {
          id: 9,
          stage_id: 'implement',
          role: 'implementer',
          body: 'Please answer me right now',
          mode: 'now',
          status: 'delivered',
          created_at: '2026-01-01T00:00:00.000Z',
          sent_at: '2026-01-01T00:00:01.000Z',
          delivered_at: '2026-01-01T00:00:02.000Z',
          author_name: 'Jwal',
        },
      ],
    });
    const { transcript } = renderTranscript(qc);

    expect(await transcript().findAllByText(/Please answer me right now/)).toHaveLength(1);
    expect(transcript().getByText('Jwal:')).toBeInTheDocument();
  });

  it('shows "expired" as text, not colour alone, for a message that missed its window', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    install({
      messages: [
        {
          id: 9,
          stage_id: 'implement',
          role: 'implementer',
          body: 'a message nobody picked up',
          mode: 'now',
          status: 'expired',
          created_at: '2026-01-01T00:00:00.000Z',
          sent_at: null,
          delivered_at: null,
          author_name: 'Ada',
        },
      ],
    });
    const { transcript } = renderTranscript(qc);

    expect(await transcript().findByText(/a message nobody picked up/)).toBeInTheDocument();
    expect(transcript().getByText('expired')).toBeInTheDocument();
  });
});

describe('Transcript: run_started event', () => {
  it('shows the workflow, branch, and the exact input the run was started with', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    install({
      events: [
        {
          type: 'run_started',
          ts: '2026-01-01T00:00:00.000Z',
          workflow: 'Feature',
          branch: 'friday/12',
          input: 'Add a dark mode toggle to settings.',
        },
      ],
    });
    const { transcript } = renderTranscript(qc);

    expect(await transcript().findByText(/Run started \(Feature\) on friday\/12/)).toBeInTheDocument();
    expect(transcript().getByText('Add a dark mode toggle to settings.')).toBeInTheDocument();
  });
});

// A run in progress streams its events in; the log has to keep following the tail
// on its own. jsdom lays nothing out, so the box's overflow is stated by hand -
// only the arithmetic on those numbers is under test.
describe('Transcript: following a run in progress', () => {
  const CLIENT_H = 300;

  function measure(box: HTMLElement, scrollHeight: number) {
    Object.defineProperty(box, 'scrollHeight', { value: scrollHeight, configurable: true });
    Object.defineProperty(box, 'clientHeight', { value: CLIENT_H, configurable: true });
  }

  // How the server's SSE stream reaches an open transcript: LiveUpdates hands
  // each message to emitLive, and useRunEvents picks it up from there.
  function arrive(text: string) {
    emitLive({
      type: 'run_event',
      run_id: 5,
      task_id: 12,
      project_id: 1,
      event: { type: 'text', ts: '2026-01-01T00:01:00.000Z', text },
    });
  }

  async function openAtBottom(qc: QueryClient) {
    install({ events: [{ type: 'text', ts: '2026-01-01T00:00:00.000Z', text: 'first line' }] });
    const utils = renderTranscript(qc);
    await utils.transcript().findByText('first line');
    const box = utils.container.querySelector('.font-mono') as HTMLElement;
    measure(box, 1000);
    box.scrollTop = 1000 - CLIENT_H; // parked at the bottom, as it opens
    fireEvent.scroll(box);
    return { ...utils, box };
  }

  it('stays at the bottom when a single event is taller than the box', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { box, transcript } = await openAtBottom(qc);

    // One long block of agent text - the common case, and far taller than any
    // fixed slack an after-the-fact measurement could allow for.
    measure(box, 3000);
    arrive('a very long paragraph of agent output');

    await waitFor(() => expect(transcript().getByText(/a very long paragraph/)).toBeInTheDocument());
    expect(box.scrollTop).toBe(3000);
  });

  it('stops following once the reader scrolls up, and resumes at the bottom', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { box, transcript } = await openAtBottom(qc);

    box.scrollTop = 0; // the reader scrolls back to read something
    fireEvent.scroll(box);
    measure(box, 3000);
    arrive('output that arrives while they are reading');

    await waitFor(() => expect(transcript().getByText(/while they are reading/)).toBeInTheDocument());
    expect(box.scrollTop).toBe(0);

    box.scrollTop = 3000 - CLIENT_H; // they scroll back down to the tail
    fireEvent.scroll(box);
    measure(box, 4000);
    arrive('and following picks up again');

    await waitFor(() => expect(transcript().getByText(/picks up again/)).toBeInTheDocument());
    expect(box.scrollTop).toBe(4000);
  });
});

// docs/workflow-speed-plan.md, "What the human sees": a run with 300 tool calls
// is more than a person reads, so a stage's tool events collapse behind one row
// by default and everything else - stage headers, results, notes - stays as it
// was.
function renderJustTranscript(qc: QueryClient, runId = 5) {
  const utils = render(
    <QueryClientProvider client={qc}>
      <Transcript runId={runId} />
    </QueryClientProvider>,
  );
  const transcript = () => within(utils.container.querySelector('.font-mono') as HTMLElement);
  return { ...utils, transcript };
}

describe('Transcript: collapsed tool calls', () => {
  it("collapses a finished stage's tool events into one row with a per-name breakdown, and expands them on click", async () => {
    const user = userEvent.setup();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    install({
      events: [
        {
          type: 'stage_start',
          ts: '2026-01-01T00:00:00.000Z',
          stage: 'implement',
          title: 'Implement',
          model: 'sonnet',
        },
        { type: 'tool', ts: '2026-01-01T00:00:01.000Z', name: 'Read', detail: 'src/foo.ts' },
        { type: 'tool', ts: '2026-01-01T00:00:02.000Z', name: 'Read', detail: 'src/bar.ts' },
        { type: 'tool', ts: '2026-01-01T00:00:03.000Z', name: 'Grep', detail: 'TODO' },
        { type: 'note', ts: '2026-01-01T00:00:04.000Z', text: 'a note left mid-stage' },
        { type: 'stage_done', ts: '2026-01-01T00:00:05.000Z', summary: 'implemented the change' },
      ],
    });
    const { transcript } = renderJustTranscript(qc);

    // Collapsed: one summary row, no individual tool detail visible yet.
    const row = await transcript().findByRole('button', { name: /3 tool calls/ });
    expect(transcript().getByText(/Read 2/)).toBeInTheDocument();
    expect(transcript().getByText(/Grep 1/)).toBeInTheDocument();
    expect(transcript().queryByText('src/foo.ts')).not.toBeInTheDocument();
    expect(transcript().queryByText('TODO')).not.toBeInTheDocument();

    // Unaffected: the stage header, a note, and the stage's own done summary
    // still render in place, expanded exactly as before.
    expect(transcript().getByText(/Implement/)).toBeInTheDocument();
    expect(transcript().getByText('a note left mid-stage')).toBeInTheDocument();
    expect(transcript().getByText(/implemented the change/)).toBeInTheDocument();

    await user.click(row);

    expect(transcript().getByText('src/foo.ts')).toBeInTheDocument();
    expect(transcript().getByText('src/bar.ts')).toBeInTheDocument();
    expect(transcript().getByText('TODO')).toBeInTheDocument();
  });

  it('shows the most recent tool call as a live line while the stage is still running, held out of the count', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    install({
      events: [
        {
          type: 'stage_start',
          ts: '2026-01-01T00:00:00.000Z',
          stage: 'implement',
          title: 'Implement',
          model: 'sonnet',
        },
        { type: 'tool', ts: '2026-01-01T00:00:01.000Z', name: 'Read', detail: 'src/foo.ts' },
        { type: 'tool', ts: '2026-01-01T00:00:02.000Z', name: 'Bash', detail: 'npm test' },
        // No stage_done: the stage is still running.
      ],
    });
    const { transcript } = renderJustTranscript(qc);

    expect(await transcript().findByRole('button', { name: /1 tool call\b/ })).toBeInTheDocument();
    expect(transcript().getByText(/currently:/)).toBeInTheDocument();
    expect(transcript().getByText(/Bash/)).toBeInTheDocument();
    expect(transcript().getByText(/npm test/)).toBeInTheDocument();
  });

  it('folds the live line into the count once the stage finishes', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    install({
      events: [
        {
          type: 'stage_start',
          ts: '2026-01-01T00:00:00.000Z',
          stage: 'implement',
          title: 'Implement',
          model: 'sonnet',
        },
        { type: 'tool', ts: '2026-01-01T00:00:01.000Z', name: 'Read', detail: 'src/foo.ts' },
        { type: 'tool', ts: '2026-01-01T00:00:02.000Z', name: 'Bash', detail: 'npm test' },
        { type: 'stage_done', ts: '2026-01-01T00:00:03.000Z', summary: 'implemented the change' },
      ],
    });
    const { transcript } = renderJustTranscript(qc);

    expect(await transcript().findByRole('button', { name: /2 tool calls/ })).toBeInTheDocument();
    expect(transcript().queryByText(/currently:/)).not.toBeInTheDocument();
  });

  // The defect this guards against: a group used to be anchored at the position
  // of a stage's first tool event, so every later tool event of that stage was
  // pulled into it even when something else - here, a note - happened in
  // between. `stage_start -> tool(A) -> note -> tool(B) -> stage_done` used to
  // render as [stage_start, tools[A,B], note, stage_done], showing B before the
  // note although it came after. A group must only span a contiguous run of
  // tool events, so the note interrupts it and B starts a group of its own.
  it('splits a stage into two tool-call groups when a non-tool event lands between them', async () => {
    install({
      events: [
        {
          type: 'stage_start',
          ts: '2026-01-01T00:00:00.000Z',
          stage: 'implement',
          title: 'Implement',
          model: 'sonnet',
        },
        { type: 'tool', ts: '2026-01-01T00:00:01.000Z', name: 'Read', detail: 'src/foo.ts' },
        { type: 'note', ts: '2026-01-01T00:00:02.000Z', text: 'a note in between' },
        { type: 'tool', ts: '2026-01-01T00:00:03.000Z', name: 'Bash', detail: 'npm test' },
        { type: 'stage_done', ts: '2026-01-01T00:00:04.000Z', summary: 'implemented the change' },
      ],
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { transcript, container } = renderJustTranscript(qc);

    await transcript().findByText(/Implement/);

    // Two separate groups of one call each, not one group of two.
    const rows = await transcript().findAllByRole('button', { name: /1 tool call\b/ });
    expect(rows).toHaveLength(2);

    // DOM order: stage header, group (A), the note, group (B), stage summary -
    // matching the order the events actually happened in.
    const text = container.querySelector('.font-mono')?.textContent ?? '';
    const stageIdx = text.indexOf('Implement');
    const firstGroupIdx = text.indexOf('1 tool call');
    const noteIdx = text.indexOf('a note in between');
    const secondGroupIdx = text.indexOf('1 tool call', firstGroupIdx + 1);
    const summaryIdx = text.indexOf('implemented the change');

    expect(stageIdx).toBeGreaterThanOrEqual(0);
    expect(firstGroupIdx).toBeGreaterThan(stageIdx);
    expect(noteIdx).toBeGreaterThan(firstGroupIdx);
    expect(secondGroupIdx).toBeGreaterThan(noteIdx);
    expect(summaryIdx).toBeGreaterThan(secondGroupIdx);
  });

  it("keeps a group's expanded state when a live SSE event appends to it", async () => {
    const user = userEvent.setup();
    install({
      events: [
        {
          type: 'stage_start',
          ts: '2026-01-01T00:00:00.000Z',
          stage: 'implement',
          title: 'Implement',
          model: 'sonnet',
        },
        // Two calls, still running: the second (Grep) is held out as the live
        // line, so the button already reads "1 tool call" for the first.
        { type: 'tool', ts: '2026-01-01T00:00:01.000Z', name: 'Read', detail: 'src/foo.ts' },
        { type: 'tool', ts: '2026-01-01T00:00:02.000Z', name: 'Grep', detail: 'TODO' },
      ],
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { transcript } = renderJustTranscript(qc);

    const row = await transcript().findByRole('button', { name: /1 tool call\b/ });
    await user.click(row);
    expect(transcript().getByText('src/foo.ts')).toBeInTheDocument();
    expect(transcript().getByText('TODO')).toBeInTheDocument();

    // A third tool call arrives one event at a time, as it would over SSE. The
    // group's own key must not change just because another event was appended,
    // or the expanded state keyed on it resets and the group would collapse
    // back on the reader.
    emitLive({
      type: 'run_event',
      run_id: 5,
      task_id: 12,
      project_id: 1,
      event: { type: 'tool', ts: '2026-01-01T00:00:03.000Z', name: 'Bash', detail: 'npm test' },
    });

    await waitFor(() => expect(transcript().getByRole('button', { name: /2 tool calls/ })).toBeInTheDocument());
    expect(transcript().getByText('src/foo.ts')).toBeInTheDocument();
    expect(transcript().getByText('TODO')).toBeInTheDocument();
    expect(transcript().getByText('npm test')).toBeInTheDocument();
  });
});

// The failure line for one tool call. A run written since tool_result exists
// reports a failure twice - once as tool_result ok:false, once as the legacy
// tool_error - and only one of those belongs on screen. A run written before
// tool_result existed carries only the legacy event, and dropping that left
// those runs with no error line at all.
describe('Transcript: the legacy tool_error', () => {
  it('drops a tool_error the matching tool_result already reports', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    install({
      events: [
        { type: 'stage_start', ts: '2026-01-01T00:00:00.000Z', stage: 'implement', title: 'Implement' },
        { type: 'tool', ts: '2026-01-01T00:00:01.000Z', tool_use_id: 'c1', name: 'Bash', detail: 'npm test' },
        { type: 'tool_result', ts: '2026-01-01T00:00:02.000Z', tool_use_id: 'c1', ok: false, text: 'exit 1' },
        { type: 'tool_error', ts: '2026-01-01T00:00:03.000Z', tool_use_id: 'c1', text: 'exit 1' },
      ],
    });
    const { transcript } = renderJustTranscript(qc);

    await transcript().findByRole('button', { name: /1 tool call/ });
    expect(transcript().getAllByText(/tool error: exit 1/)).toHaveLength(1);
  });

  it('keeps the legacy line for an old run that never wrote a tool_result', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    install({
      events: [
        { type: 'stage_start', ts: '2026-01-01T00:00:00.000Z', stage: 'implement', title: 'Implement' },
        { type: 'tool', ts: '2026-01-01T00:00:01.000Z', name: 'Bash', detail: 'npm test' },
        { type: 'tool_error', ts: '2026-01-01T00:00:02.000Z', text: 'the command was not found' },
        { type: 'stage_failed', ts: '2026-01-01T00:00:03.000Z', attempt: 1, error: 'the stage did not finish' },
      ],
    });
    const { transcript } = renderJustTranscript(qc);

    expect(await transcript().findByText(/tool error: the command was not found/)).toBeInTheDocument();
  });
});
