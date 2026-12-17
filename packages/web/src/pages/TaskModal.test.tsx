import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import TaskModal from './TaskModal';
import type { AiDraft, Attachment, BoardData, ComposerState, ProjectDetail, TaskDetail } from '../api';
import { emitLive } from '../live';
import type { TaskAt } from './task/hooks';
import type { TabId } from './task/tabs/types';
import { makeQuestion, makeRun, makeStage, makeTask } from './task/thread/fixtureRows';
import {
  at,
  done,
  inReview,
  notStarted,
  waitingOnAgentQuestion,
  waitingOnFailure,
  waitingOnPlanGate,
  workingLive,
} from './task/thread/fixtures';

// The task page as a person meets it: one status line that says where the work
// stands, one primary action for that state, the thread, and the box. Every
// state comes from the thread fixtures (task/thread/fixtures.ts) so the page and
// the thread model are always exercised against the same data.

const adminProject: ProjectDetail = {
  project: {
    id: 1,
    name: 'Reports',
    role: 'admin',
    auto_run: false,
    max_concurrent: 2,
    max_run_cost: 0,
    auto_approve_plans: false,
    path: '/tmp/reports',
    prefix: null,
    default_repo_id: 1,
    default_workflow_id: 1,
    github_account: null,
  },
  repos: [
    {
      id: 1,
      project_id: 1,
      name: 'reports',
      path: '/tmp/reports',
      default_branch: 'main',
      has_remote: 1,
      full_name: 'acme/reports',
      clone_url: null,
      source: 'local',
      is_reference: 0,
      last_synced_at: null,
      role: null,
      role_source: 'proposed',
      consumes: [],
    },
  ],
  labels: [],
  members: [
    { id: 2, email: 'ana@example.com', name: 'Ana', role: 'admin', avatar_color: '#6e8bff', project_role: 'admin' },
  ],
  workflows: [{ id: 1, name: 'Feature', description: '', source: 'builtin' }],
  spend: 0,
};

const memberProject: ProjectDetail = {
  ...adminProject,
  project: { ...adminProject.project, role: 'member' },
};

const LIVE_OPTIONS = {
  can_replan: true,
  plan_stage: 'Plan',
  current_stage: 'Implement',
  replan_reruns: ['Plan', 'Implement'],
  append_reruns: ['Test'],
  live: true,
  live_role: 'implementer',
  roles: ['implementer'],
  not_live_reason: null,
};

function makeAttachment(over: Partial<Attachment> = {}): Attachment {
  return {
    id: 1,
    owner_kind: 'task',
    owner_id: 1,
    bucket: null,
    kind: 'input',
    sha256: 'abc',
    filename: 'screenshot.png',
    media_type: 'image/png',
    bytes: 2048,
    title: null,
    created_by: null,
    created_at: '2026-08-28T00:00:00.000Z',
    ...over,
  };
}

function makeAiDraft(over: Partial<AiDraft> = {}): AiDraft {
  return {
    id: 55,
    project_id: 1,
    status: 'running',
    from_scratch: true,
    input: {
      title: '',
      description: 'fix the login redirect',
      priority: 'P2',
      workflow_id: null,
      repo_ids: [],
      label_ids: [],
    },
    draft: null,
    error: null,
    cost_usd: 0,
    attachment_bucket: null,
    created_at: '2026-08-28T00:00:00.000Z',
    updated_at: '2026-08-28T00:00:00.000Z',
    last_event: null,
    ...over,
  };
}

// What GET /composer says the box would do, defaulted to the quick-change state
// a finished task is in. The box repeats this verbatim, so a test that cares
// about the words passes its own.
function makeComposerState(over: Partial<ComposerState> = {}): ComposerState {
  return {
    action: 'change',
    label: 'Ask for the change',
    helper: 'A quick change on the same branch; the pull request just updates.',
    question_id: null,
    run_id: null,
    can_interrupt: false,
    can_replan: false,
    reverify: false,
    can_ask: true,
    target: 'code',
    ...over,
  };
}

function installFetchMock(
  detail: TaskDetail,
  opts: {
    deleteOk?: boolean;
    deleteError?: string;
    composer?: Partial<ComposerState>;
    // Product tasks plan, Phase 5b: the board payload a subtask-bearing task
    // fetches for depsByTask, the "waits for" chip's only source.
    board?: Partial<BoardData>;
  } = {},
) {
  const fetchMock = vi.fn(async (url: string, init: any = {}) => {
    const method = init.method ?? 'GET';
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;

    if (url === '/api/tasks/1' && method === 'GET') return json(detail);
    if (url === '/api/tasks/1' && method === 'DELETE') {
      if (opts.deleteOk === false) return json({ error: opts.deleteError ?? 'cancel the active run first' }, 400);
      return json({ ok: true });
    }
    if (url === '/api/tasks/1/composer' && method === 'GET') return json(makeComposerState(opts.composer));
    if (url === '/api/tasks/1/say' && method === 'POST')
      return json({ action: 'change', ack: 'On it. A quick change is starting on the same branch.' });
    if (url === '/api/tasks/1/followup' && method === 'POST') return json({ queued: false });
    if (/^\/api\/runs\/\d+\/stages\/[^/]+\/say$/.test(url) && method === 'POST')
      return json({ delivery: 'revise', restarted: [] });
    if (/^\/api\/runs\/\d+\/events$/.test(url)) return json([]);
    if (/^\/api\/runs\/\d+\/messages$/.test(url)) return json([]);
    if (/^\/api\/runs\/\d+\/intervention-options$/.test(url)) return json(LIVE_OPTIONS);
    // The review card's diff. DiffView reads the payload's fields directly, so
    // the catch-all below is not enough: it needs the real shape.
    if (/^\/api\/runs\/\d+\/diff$/.test(url)) return json({ diff: '', stat: '', ahead: 0 });
    if (url === '/api/projects/1/tasks/improve' && method === 'POST') return json(makeAiDraft(), 202);
    if (url === '/api/projects/1/board' && method === 'GET') return json({ drafts: [], depsByTask: {}, ...opts.board });
    if (url.startsWith('/api/attachments') && method === 'GET') return json({ attachments: [] });
    if (url.startsWith('/api/attachments') && method === 'POST')
      return json(
        makeAttachment({ id: 9, filename: init.headers['x-filename'], media_type: init.headers['Content-Type'] }),
      );
    // Absorb the refetches invalidateQueries() triggers after every write.
    if (url.startsWith('/api/')) return json({});
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

type FetchMock = ReturnType<typeof installFetchMock>;
const callsTo = (fetchMock: FetchMock, url: string, method = 'POST') =>
  fetchMock.mock.calls.filter(c => c[0] === url && (c[1]?.method ?? 'GET') === method);

function renderModal(
  detail: TaskDetail,
  opts: {
    project?: ProjectDetail;
    initialTab?: TabId;
    initialAt?: TaskAt;
    deleteOk?: boolean;
    deleteError?: string;
    composer?: Partial<ComposerState>;
    board?: Partial<BoardData>;
  } = {},
) {
  const fetchMock = installFetchMock(detail, opts);
  const onClose = vi.fn();
  const onTabChange = vi.fn();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <TaskModal
          taskId={1}
          project={opts.project ?? adminProject}
          initialTab={opts.initialTab}
          initialAt={opts.initialAt}
          onTabChange={onTabChange}
          onClose={onClose}
          onOpenTask={vi.fn()}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { fetchMock, onClose, onTabChange };
}

// The ids scrollToKey asked for, in order. jsdom has no scrollIntoView at all,
// so this both supplies it and records what the page tried to scroll to.
let scrolled: string[] = [];

beforeEach(() => {
  scrolled = [];
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.id);
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const openMenu = async (user: ReturnType<typeof userEvent.setup>) =>
  user.click(await screen.findByRole('button', { name: 'Task actions' }));

// The properties rail is on the page in every state now, beside whichever tab
// is open - there is nothing to open first (docs/task-tabs-plan.md, "Rail").
const rail = () => screen.getByRole('complementary', { name: 'Task properties' });

// The task's own tab bar (`role="tablist"` named "Task") and the stage strip a
// task with runs shows inside the open Chat tab (`role="tablist"` named
// "Stages") both use role="tab", and "Plan" names a tab in each - so every
// lookup here is scoped to the outer tablist.
const tabButton = (name: string) =>
  within(screen.getByRole('tablist', { name: 'Task' })).getByRole('tab', { name: new RegExp(`^${name}`) });

// The header's own primary action sits beside its visible <h2> - the dialog's
// own sr-only title is a second, hidden one - distinct from a same-named
// button the selected stage's controls show below it (Stop, in particular, is
// offered in both places at once for a running stage).
const headerAction = (name: string | RegExp) => {
  const heading = screen.getAllByRole('heading', { level: 2 }).find(h => !h.className.includes('sr-only'));
  return within((heading as HTMLElement).parentElement as HTMLElement).getByRole('button', { name });
};

describe('TaskModal - the status line and its one action', () => {
  it('a task nobody has started says so, and offers Start working', async () => {
    renderModal(notStarted());

    expect(await screen.findByText('Not started yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Start working/ })).toBeInTheDocument();
  });

  it('a working task names the step it is on and offers Stop', async () => {
    renderModal(workingLive());

    expect(await screen.findByText(/Friday is working · Implement, step 2 of 3/)).toBeInTheDocument();
    expect(headerAction('Stop')).toBeInTheDocument();
  });

  // The line says what is wanted, not what the runner wrote to itself: a plan
  // gate is a plan to look at, a failed step names the step, a check names what
  // it checked, and only the agent's own question is already in a person's words.
  it('a plan gate asks for a go-ahead, and its button opens the plan', async () => {
    renderModal(waitingOnPlanGate());

    expect(await screen.findByText('Friday needs your go-ahead on the plan')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Review the plan/ })).toBeInTheDocument();
    expect(screen.queryByText(/stage output/)).not.toBeInTheDocument();
  });

  it("draws the open question's card on the Chat tab, so Answer has somewhere to land", async () => {
    renderModal(waitingOnAgentQuestion());

    expect(await screen.findByRole('button', { name: 'Answer' })).toBeInTheDocument();
    const card = await screen.findByText(/Friday needs you · asked/);
    expect(card).toBeInTheDocument();
    expect(screen.getAllByText(/Should the export button say "Export CSV"/).length).toBeGreaterThan(1);
  });

  it('a gate on a later step says which step, not the plan', async () => {
    renderModal(
      waitingOnFailure({
        questions: [
          makeQuestion({
            id: 14,
            run_id: 100,
            stage_id: 'test',
            stage_index: 1,
            kind: 'gate',
            question: 'Review the "Test" stage output.',
          }),
        ],
      }),
    );

    expect(await screen.findByText('Friday needs your go-ahead on the Test step')).toBeInTheDocument();
  });

  it('a step that failed names the step, and offers Answer', async () => {
    renderModal(waitingOnFailure());

    expect(await screen.findByText('Friday needs you · the Test step failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Answer' })).toBeInTheDocument();
  });

  it('a check that did not pass names the step it checked', async () => {
    renderModal(
      waitingOnFailure({
        questions: [
          makeQuestion({
            id: 13,
            run_id: 100,
            stage_id: 'test',
            stage_index: 1,
            kind: 'check',
            question: 'Round 3 found: the CSV is missing its header row.',
          }),
        ],
      }),
    );

    expect(await screen.findByText('Friday needs you · the check on Test did not pass')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Answer' })).toBeInTheDocument();
  });

  it("quotes the agent's own question as it is: it was already written for a person", async () => {
    renderModal(waitingOnAgentQuestion());

    expect(await screen.findByText(/Friday needs you · Should the export button say "Export CSV"/)).toBeInTheDocument();
  });

  it('a failed run names the step that failed and offers Try again', async () => {
    const failed = makeRun({
      status: 'failed',
      finished_at: '1970-01-01T00:05:00.000Z',
      stages: [
        makeStage({ id: 'plan', title: 'Plan', status: 'done' }),
        makeStage({ id: 'test', title: 'Test', status: 'failed' }),
      ],
    });
    const { fetchMock } = renderModal(notStarted({ task: makeTask({ status: 'ready' }), runs: [failed] }));
    const user = userEvent.setup();

    expect(await screen.findByText('Stopped: the Test step failed')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Try again/ }));

    await waitFor(() => expect(callsTo(fetchMock, '/api/tasks/1/start')).toHaveLength(1));
  });

  it('a run canceled by hand reads as stopped, and can be started again', async () => {
    const canceled = makeRun({ status: 'canceled', finished_at: '1970-01-01T00:05:00.000Z' });
    renderModal(notStarted({ task: makeTask({ status: 'ready' }), runs: [canceled] }));

    expect(await screen.findByText(/^Stopped by you · /)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Start working/ })).toBeInTheDocument();
  });

  it('a task in review names its PR, approves from the header and sends back from the menu', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderModal(inReview());

    // Said twice on purpose: the header's status line, and again as the heading
    // of the review card the thread ends on (docs/task-page-plan.md's "Header"
    // and "The thread" tables both name it).
    expect(await screen.findAllByText('Ready for your review')).toHaveLength(2);
    expect(screen.getByRole('link', { name: /PR #42/ })).toHaveAttribute(
      'href',
      'https://github.com/acme/reports/pull/42',
    );
    expect(screen.getByText(/shortcuts: a approve · r reopen/)).toBeInTheDocument();

    // The header's Approve, which comes before the review card's own copy of it.
    await user.click(screen.getAllByRole('button', { name: /Approve/ })[0]);
    await waitFor(() => expect(callsTo(fetchMock, '/api/tasks/1/finish')).toHaveLength(1));
    expect(JSON.parse(callsTo(fetchMock, '/api/tasks/1/finish')[0][1].body)).toEqual({ action: 'approve' });

    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: /Send back/ }));
    await waitFor(() => expect(callsTo(fetchMock, '/api/tasks/1/finish')).toHaveLength(2));
    expect(JSON.parse(callsTo(fetchMock, '/api/tasks/1/finish')[1][1].body)).toEqual({ action: 'reopen' });
  });

  it('a merged task says when it landed, has no primary action, and keeps Run again in the menu', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderModal(done());

    expect(await screen.findByText(/^Done · merged /)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start working|Approve|Try again/ })).not.toBeInTheDocument();

    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: /Run again/ }));
    await waitFor(() => expect(callsTo(fetchMock, '/api/tasks/1/start')).toHaveLength(1));
  });

  // Task #115: proof of a finished task can be asked for from here too, not
  // only from the bar on the Evidence tab.
  it('offers Generate evidence on a done task, behind the one endpoint that picks the mechanism', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderModal(done());

    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: /Generate evidence/ }));
    await waitFor(() => expect(callsTo(fetchMock, '/api/tasks/1/evidence/generate')).toHaveLength(1));
  });

  it('does not offer Generate evidence while the work is still under review', async () => {
    const user = userEvent.setup();
    renderModal(inReview());

    await openMenu(user);
    expect(screen.queryByRole('menuitem', { name: /Generate evidence/ })).not.toBeInTheDocument();
  });
});

// Task #110: a quick change that asked for the flows to be re-recorded lands in
// two parts. The revise run finalizes - which moves the task to 'review' - and
// only then does the re-verify start, driving the same worktree for minutes.
// Nothing about that state is ready for a person to look at: the recording it
// would be judged on is still being made, and approving it would pull the
// worktree out from under the recording. So neither the header nor the rail may
// say the task is in review while `reverify.running` is true.
describe('TaskModal - while a re-verify is running', () => {
  const reverifying = () => inReview({ reverify: { running: true, started_at: at(1000) } });

  it('the header does not say the task is ready for review', async () => {
    renderModal(reverifying());
    await screen.findByRole('tab', { name: /^Chat/ });

    // Said in two places when it is true - the status line and the review card
    // the thread ends on - so neither may be there while the recording is still
    // being made.
    expect(screen.queryAllByText('Ready for your review')).toHaveLength(0);
  });

  it('the rail does not read In Review, and offers no approval yet', async () => {
    renderModal(reverifying());
    await screen.findByRole('tab', { name: /^Chat/ });

    expect(within(rail()).queryByText('In Review')).not.toBeInTheDocument();
    expect(within(rail()).queryByRole('button', { name: /Approve, mark done/ })).not.toBeInTheDocument();
  });
});

// Product tasks plan, Phase 5a: a task with subtasks is an umbrella - it never
// runs itself, so its header replaces every run control with the one true fact
// about it (services/startTask.ts refuses a start with "this task is an
// umbrella for its subtasks: start them instead").
describe('TaskModal - umbrella tasks', () => {
  it('says work happens in the subtasks instead of offering Start working', async () => {
    renderModal(notStarted({ subtasks: [makeTask({ id: 8, task_number: 43, title: 'Write the CSV formatter' })] }));

    expect(await screen.findByText('This task runs through its subtasks.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start working/ })).not.toBeInTheDocument();
  });

  it('reads as working while a subtask is under way, not "Not started yet"', async () => {
    renderModal(
      notStarted({
        task: makeTask({ status: 'running' }),
        subtasks: [
          makeTask({ id: 8, task_number: 43, title: 'Write the CSV formatter', status: 'done' }),
          makeTask({ id: 9, task_number: 44, title: 'Wire it up', status: 'running' }),
        ],
      }),
    );

    expect(await screen.findByText('Friday is working through its subtasks · 1 of 2 done')).toBeInTheDocument();
    expect(screen.queryByText('Not started yet')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Stop$/ })).not.toBeInTheDocument();
  });

  it('hides Run again from the menu once a done umbrella has settled', async () => {
    const user = userEvent.setup();
    renderModal(
      notStarted({
        task: makeTask({ status: 'done' }),
        subtasks: [makeTask({ id: 8, task_number: 43, title: 'Write the CSV formatter', status: 'done' })],
      }),
    );
    await screen.findByText('This task runs through its subtasks.');

    await openMenu(user);
    expect(screen.queryByRole('menuitem', { name: /Run again/ })).not.toBeInTheDocument();
  });
});

describe('TaskModal - scrolling to a card', () => {
  it('the primary action scrolls the thread to the step holding the open question', async () => {
    const user = userEvent.setup();
    renderModal(waitingOnPlanGate());

    await user.click(await screen.findByRole('button', { name: /Review the plan/ }));

    expect(scrolled).toEqual(['thread-stage-100-plan']);
  });

  it('keeps the stage strip outside the scrolling chat, so no text renders under it', async () => {
    renderModal(workingLive());

    const strip = await screen.findByRole('tablist', { name: 'Stages' });
    const scroller = document.querySelector<HTMLElement>('[data-assistant-scroll="Task"]');
    expect(scroller).not.toBeNull();
    expect(scroller!.contains(strip)).toBe(false);
    expect(scroller!.className).toContain('overflow-y-auto');
    expect(scroller!.className).toContain('scroll-pt-5');
    // The strip comes before the scroller in the same column.
    const stripBar = strip.parentElement!;
    expect(stripBar.parentElement).toBe(scroller!.parentElement!.parentElement);
    expect(stripBar.compareDocumentPosition(scroller!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a stage tab in the strip selects that stage and shows its chat', async () => {
    const user = userEvent.setup();
    renderModal(workingLive());

    const stages = within(await screen.findByRole('tablist', { name: 'Stages' }));
    expect(stages.getByRole('tab', { name: /^Implement/ })).toHaveAttribute('aria-selected', 'true');
    // The box's own label follows the selected stage, so it is the clearest
    // proof the chat below the strip switched with it.
    expect(await screen.findByRole('button', { name: 'Send to Implement' })).toBeInTheDocument();

    await user.click(stages.getByRole('tab', { name: /^Plan/ }));

    expect(stages.getByRole('tab', { name: /^Plan/ })).toHaveAttribute('aria-selected', 'true');
    expect(stages.getByRole('tab', { name: /^Implement/ })).toHaveAttribute('aria-selected', 'false');
    expect(await screen.findByRole('button', { name: 'Send to Plan' })).toBeInTheDocument();
  });

  it('at=plan lands on the plan step', async () => {
    renderModal(waitingOnPlanGate(), { initialAt: 'plan' });

    await waitFor(() => expect(scrolled).toEqual(['thread-stage-100-plan']));
  });

  it('at=review lands on the review card', async () => {
    renderModal(inReview(), { initialAt: 'review' });

    await waitFor(() => expect(scrolled).toEqual(['thread-review-100']));
  });

  it('at=composer focuses the box instead of scrolling', async () => {
    renderModal(workingLive(), { initialAt: 'composer' });

    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Talk to this stage' })).toHaveFocus());
    expect(scrolled).toEqual([]);
  });
});

// The tab bar is the record coming back: Chat is how a person drives the task,
// and the tabs beside it are what the task is and what it produced
// (docs/task-tabs-plan.md, "Tab bar"; Map from task 142). What is under test
// here is the shell: which tab is open, what the badges say, and that switching
// is reported back to whoever owns the URL.
describe('TaskModal - the tab bar', () => {
  const TABS = ['Chat', 'Spec', 'Plan', 'Runs', 'Map', 'Evidence', 'Activity'];

  it('shows the seven tabs in order and opens on Chat', async () => {
    renderModal(inReview());
    await screen.findAllByText('Ready for your review');

    const taskTabs = within(screen.getByRole('tablist', { name: 'Task' }));
    expect(taskTabs.getAllByRole('tab').map(t => t.textContent?.replace(/\d+$/, ''))).toEqual(TABS);
    expect(tabButton('Chat')).toHaveAttribute('aria-selected', 'true');
    // The box belongs to Chat alone, so its presence is how the panel is read.
    expect(screen.getByRole('textbox', { name: 'Talk to this stage' })).toBeInTheDocument();
  });

  it('a ?tab= deep link opens that tab instead, and takes the box with it', async () => {
    renderModal(inReview(), { initialTab: 'runs' });
    await screen.findAllByText('Ready for your review');

    expect(tabButton('Runs')).toHaveAttribute('aria-selected', 'true');
    expect(tabButton('Chat')).toHaveAttribute('aria-selected', 'false');
    expect(screen.queryByRole('textbox', { name: 'Talk to this task' })).not.toBeInTheDocument();
  });

  it('switching tabs reports the new tab, and switching back reports chat', async () => {
    const user = userEvent.setup();
    const { onTabChange } = renderModal(inReview());
    await screen.findAllByText('Ready for your review');

    await user.click(tabButton('Evidence'));

    expect(tabButton('Evidence')).toHaveAttribute('aria-selected', 'true');
    expect(onTabChange).toHaveBeenLastCalledWith('evidence');

    await user.click(tabButton('Chat'));

    expect(onTabChange).toHaveBeenLastCalledWith('chat');
    expect(await screen.findByRole('textbox', { name: 'Talk to this stage' })).toBeInTheDocument();
  });

  it('moves between tabs with the arrow keys, wrapping at the ends', async () => {
    const user = userEvent.setup();
    renderModal(inReview());
    await screen.findAllByText('Ready for your review');

    await user.click(tabButton('Chat'));
    await user.keyboard('{ArrowRight}');

    expect(tabButton('Spec')).toHaveAttribute('aria-selected', 'true');
    expect(tabButton('Spec')).toHaveFocus();

    await user.keyboard('{ArrowLeft}{ArrowLeft}');

    expect(tabButton('Activity')).toHaveAttribute('aria-selected', 'true');
  });

  it('counts the runs on Runs, and the recorded flows on Evidence', async () => {
    renderModal(inReview());
    await screen.findAllByText('Ready for your review');

    expect(tabButton('Runs')).toHaveTextContent('1');
    // One recorded flow; its two frames belong to it, so they are not counted
    // twice.
    expect(tabButton('Evidence')).toHaveTextContent('1');
  });

  it('counts a loose evidence file on Evidence alongside the recorded flows', async () => {
    const base = inReview();
    renderModal(
      inReview({
        attachments: [...(base.attachments ?? []), makeAttachment({ id: 30, kind: 'evidence', filename: 'run.txt' })],
      }),
    );
    await screen.findAllByText('Ready for your review');

    expect(tabButton('Evidence')).toHaveTextContent('2');
  });

  it('marks Chat while Friday needs a person, and Plan while the plan gate is open', async () => {
    renderModal(waitingOnPlanGate());
    await screen.findByText('Friday needs your go-ahead on the plan');

    expect(within(tabButton('Chat')).getByLabelText('Friday needs you')).toBeInTheDocument();
    expect(within(tabButton('Plan')).getByLabelText('a plan is waiting for you')).toBeInTheDocument();
  });

  it('leaves Chat and Plan unmarked once nothing is waiting', async () => {
    renderModal(inReview());
    await screen.findAllByText('Ready for your review');

    expect(within(tabButton('Chat')).queryByLabelText('Friday needs you')).not.toBeInTheDocument();
    expect(within(tabButton('Plan')).queryByLabelText('a plan is waiting for you')).not.toBeInTheDocument();
  });
});

// The rail is the ticket's own record - what it is, not what it did - beside
// whichever tab is open. The Details sheet it replaces is gone, and so is the
// menu item that opened it.
describe('TaskModal - the properties rail', () => {
  it('shows the fields on every tab, with no Details item left in the menu', async () => {
    const user = userEvent.setup();
    renderModal(inReview());
    await screen.findAllByText('Ready for your review');

    for (const label of ['Status', 'Pull request', 'Priority', 'Assignee', 'Due date', 'Labels', 'Workflow'])
      expect(within(rail()).getByText(label)).toBeInTheDocument();
    expect(within(rail()).getByText('Repositories')).toBeInTheDocument();

    await user.click(tabButton('Activity'));
    expect(within(rail()).getByText('Priority')).toBeInTheDocument();

    await openMenu(user);
    expect(screen.queryByRole('menuitem', { name: /Details/ })).not.toBeInTheDocument();
  });

  it('has no branch, cost or context size: those belong to a run', async () => {
    renderModal(inReview());
    await screen.findAllByText('Ready for your review');

    for (const label of ['Branch', 'Cost', 'Context size', 'Subtasks', 'Ticket order'])
      expect(within(rail()).queryByText(label)).not.toBeInTheDocument();
  });

  it('approves and sends back from the rail while the task is in review', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderModal(inReview());
    await screen.findAllByText('Ready for your review');

    await user.click(within(rail()).getByRole('button', { name: /Approve, mark done/ }));
    await waitFor(() => expect(callsTo(fetchMock, '/api/tasks/1/finish')).toHaveLength(1));
    expect(JSON.parse(callsTo(fetchMock, '/api/tasks/1/finish')[0][1].body)).toEqual({ action: 'approve' });

    await user.click(within(rail()).getByRole('button', { name: /Send back to Ready/ }));
    await waitFor(() => expect(callsTo(fetchMock, '/api/tasks/1/finish')).toHaveLength(2));
    expect(JSON.parse(callsTo(fetchMock, '/api/tasks/1/finish')[1][1].body)).toEqual({ action: 'reopen' });
  });

  it('offers Rerun this task on a finished one, and starts a run', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderModal(done());
    await screen.findByText(/^Done · merged /);

    await user.click(within(rail()).getByRole('button', { name: /Rerun this task/ }));

    await waitFor(() => expect(callsTo(fetchMock, '/api/tasks/1/start')).toHaveLength(1));
  });

  it('edits a field through PATCH /api/tasks/:id', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderModal(notStarted());
    await screen.findByText('Not started yet');

    // The repository chips are the one field a click settles outright; the
    // selects are Radix listboxes, covered where the primitive itself is.
    await user.click(within(rail()).getByRole('button', { name: 'reports' }));

    await waitFor(() => expect(callsTo(fetchMock, '/api/tasks/1', 'PATCH')).toHaveLength(1));
    expect(JSON.parse(callsTo(fetchMock, '/api/tasks/1', 'PATCH')[0][1].body)).toEqual({ repo_ids: [] });
  });
});

describe('TaskModal - delete task', () => {
  it('offers Delete task to project admins, on the rail and in the menu', async () => {
    const user = userEvent.setup();
    const { onClose } = renderModal(notStarted());
    await screen.findByText('Not started yet');

    await openMenu(user);
    expect(screen.getByRole('menuitem', { name: /Delete task/ })).toBeInTheDocument();

    // Escape shuts the menu and nothing else - the task stays open behind it.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(onClose).not.toHaveBeenCalled();

    expect(within(rail()).getByRole('button', { name: /Delete task/ })).toBeInTheDocument();
  });

  it('does not offer it to non-admin members', async () => {
    renderModal(notStarted(), { project: memberProject });
    await screen.findByText('Not started yet');

    expect(within(rail()).queryByRole('button', { name: /Delete task/ })).not.toBeInTheDocument();
  });

  it('asks for confirmation before calling the API', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderModal(notStarted());
    await screen.findByText('Not started yet');

    await user.click(within(rail()).getByRole('button', { name: /Delete task/ }));

    expect(within(rail()).getByText(/Delete this task\? This cannot be undone\./)).toBeInTheDocument();
    expect(callsTo(fetchMock, '/api/tasks/1', 'DELETE')).toHaveLength(0);
  });

  it('restores the Delete task button when the confirmation is dismissed', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderModal(notStarted());
    await screen.findByText('Not started yet');

    await user.click(within(rail()).getByRole('button', { name: /Delete task/ }));
    await user.click(within(rail()).getByRole('button', { name: 'Cancel' }));

    expect(within(rail()).queryByText(/Delete this task\?/)).not.toBeInTheDocument();
    expect(within(rail()).getByRole('button', { name: /Delete task/ })).toBeInTheDocument();
    expect(callsTo(fetchMock, '/api/tasks/1', 'DELETE')).toHaveLength(0);
  });

  it('calls DELETE /api/tasks/:id and closes the page on a confirmed deletion', async () => {
    const user = userEvent.setup();
    const { fetchMock, onClose } = renderModal(notStarted());
    await screen.findByText('Not started yet');

    await user.click(within(rail()).getByRole('button', { name: /Delete task/ }));
    await user.click(within(rail()).getByRole('button', { name: /Confirm delete/ }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(callsTo(fetchMock, '/api/tasks/1', 'DELETE')).toHaveLength(1);
  });

  it('stays open and does not close when the server refuses', async () => {
    const user = userEvent.setup();
    const { onClose } = renderModal(notStarted(), { deleteOk: false, deleteError: 'cancel the active run first' });
    await screen.findByText('Not started yet');

    await user.click(within(rail()).getByRole('button', { name: /Delete task/ }));
    await user.click(within(rail()).getByRole('button', { name: /Confirm delete/ }));

    await waitFor(() => expect(within(rail()).getByRole('button', { name: /Confirm delete/ })).not.toBeDisabled());
    expect(onClose).not.toHaveBeenCalled();
  });
});

// The box is pinned at the foot of the page in every state and posts everything
// a person says to POST /say, labelled by what GET /composer says Send would do
// (docs/task-page-plan.md, "The box"). Its own states are covered in
// task/composer/TaskComposer.test.tsx; what matters here is that the page mounts
// it, that it keeps the multiline, paste-to-attach behaviour Quick change had
// (task #81), and that the words reach the task.
describe('TaskModal - the box', () => {
  // The box is deliberately unusable until GET /composer has said what Send
  // would do, so anything that types into it waits for that first.
  const findBox = async () => {
    const el = await screen.findByRole('textbox', { name: 'Talk to this task' });
    await waitFor(() => expect(el).not.toBeDisabled());
    return el;
  };

  // A task with runs shows the StageBox instead: labelled by the open stage,
  // and its helper line is driven by that stage's own status rather than by
  // GET /composer (docs/task-chat-plan.md, "The box").
  it('labels Send with what it would do, and says so under the box', async () => {
    renderModal(inReview());

    // inReview()'s last stage, "Verify in browser", is done and last in its
    // run, so the box resumes it and nothing after it.
    expect(await screen.findByRole('button', { name: 'Send to Verify in browser' })).toBeInTheDocument();
    expect(screen.getByText('Resumes this stage')).toBeInTheDocument();
  });

  it('accepts multi-line text, sends on Enter, and keeps Shift+Enter as a newline', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderModal(inReview());

    const box = await screen.findByRole('textbox', { name: 'Talk to this stage' });
    await user.type(box, 'line one{Shift>}{enter}{/Shift}line two');

    expect(box).toHaveValue('line one\nline two');
    expect(callsTo(fetchMock, '/api/runs/100/stages/verify/say')).toHaveLength(0);

    await user.type(box, '{enter}');

    await waitFor(() => expect(callsTo(fetchMock, '/api/runs/100/stages/verify/say')).toHaveLength(1));
    expect(JSON.parse(callsTo(fetchMock, '/api/runs/100/stages/verify/say')[0][1].body)).toEqual({
      text: 'line one\nline two',
    });
    await waitFor(() => expect(box).toHaveValue(''));
  });

  // StageBox has no paste-to-attach: that stayed on the pre-run box, so this
  // moves to a fixture with no runs, where the old ThreadChat/TaskComposer box
  // still renders (see the report for why).
  it('attaches a pasted screenshot straight to the task, not just decoratively', async () => {
    const { fetchMock } = renderModal(notStarted());

    const box = await findBox();
    const file = new File(['binary'], 'screenshot.png', { type: 'image/png' });
    fireEvent.paste(box, { clipboardData: { files: [file] } });

    await screen.findByAltText('screenshot.png');
    expect(box).toHaveValue('');

    const upload = fetchMock.mock.calls.find(c => c[0].startsWith('/api/attachments') && c[1]?.method === 'POST');
    expect(upload![0]).toBe('/api/attachments?owner_kind=task&owner_id=1');
  });
});

// The thread reads bottom-up: a person coming back to a task wants the card
// Friday is on now, not the spec they wrote an hour ago. jsdom lays nothing out,
// so the container's overflow is stated by hand - only the arithmetic on those
// numbers is under test.
describe('TaskModal - the thread follows its tail', () => {
  const CLIENT_H = 500;
  let scrollHeight = 2000;

  beforeEach(() => {
    scrollHeight = 2000;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => scrollHeight });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => CLIENT_H });
  });

  afterEach(() => {
    delete (HTMLElement.prototype as any).scrollHeight;
    delete (HTMLElement.prototype as any).clientHeight;
  });

  const thread = () => document.querySelector('[data-assistant-scroll="Task"]') as HTMLElement;

  // How the server's SSE stream reaches an open task: LiveUpdates hands each
  // message to emitLive, and useRunEvents picks it up from there.
  const arrive = (text: string) =>
    emitLive({
      type: 'run_event',
      run_id: 100,
      task_id: 1,
      project_id: 1,
      // Stamped for the stage workingLive()'s run is running - Implement, the
      // one StageChat has open by default - so a test that reads the rendered
      // text actually finds it; buildStageThread drops any event whose stage
      // does not match the one on screen.
      event: { type: 'text', ts: '2026-09-01T09:03:00.000Z', text, stage: 'implement' },
    });

  it('opens on the bottom of the thread and stays there as it grows', async () => {
    renderModal(workingLive());
    await screen.findByText(/Friday is working/);

    const box = thread();
    await waitFor(() => expect(box.scrollTop).toBe(2000));

    scrollHeight = 3000;
    arrive('and here is the next thing it did');

    await waitFor(() => expect(box.scrollTop).toBe(3000));
  });

  it('stops following once the reader scrolls up, and resumes at the bottom', async () => {
    renderModal(workingLive());
    await screen.findByText(/Friday is working/);
    const box = thread();
    await waitFor(() => expect(box.scrollTop).toBe(2000));

    box.scrollTop = 0; // the reader scrolls back to read the ask
    fireEvent.scroll(box);
    scrollHeight = 3000;
    arrive('something that arrives while they are reading');

    await waitFor(() => expect(screen.getAllByText(/while they are reading/).length).toBeGreaterThan(0));
    expect(box.scrollTop).toBe(0);

    box.scrollTop = 3000 - CLIENT_H; // and back down to the tail
    fireEvent.scroll(box);
    scrollHeight = 4000;
    arrive('and following picks up again');

    await waitFor(() => expect(box.scrollTop).toBe(4000));
  });

  it('lands on the card at=plan asked for instead of the tail', async () => {
    renderModal(waitingOnPlanGate(), { initialAt: 'plan' });

    await waitFor(() => expect(scrolled).toEqual(['thread-stage-100-plan']));
    expect(thread().scrollTop).toBe(0);
  });

  it('takes the reader back to the bottom once the box has sent', async () => {
    const user = userEvent.setup();
    renderModal(inReview());
    const el = await screen.findByRole('textbox', { name: 'Talk to this stage' });

    const box = thread();
    box.scrollTop = 0; // reading something further up when the thought arrives
    fireEvent.scroll(box);
    await user.type(el, 'make the button blue{enter}');

    await waitFor(() => expect(box.scrollTop).toBe(2000));
  });

  // The header's "Review the plan" scrolls to the plan card, which the hook
  // reads as the reader having scrolled away - so nothing above pins the
  // bottom for them once they act on it. The pill is the one thing that can.
  it('offers a Jump to the latest pill once new content arrives while scrolled away, and it takes the reader to the bottom', async () => {
    const user = userEvent.setup();
    renderModal(workingLive());
    await screen.findByText(/Friday is working/);
    const box = thread();
    await waitFor(() => expect(box.scrollTop).toBe(2000));

    box.scrollTop = 0; // reading something further up
    fireEvent.scroll(box);
    expect(screen.queryByRole('button', { name: /Jump to the latest/ })).not.toBeInTheDocument();

    scrollHeight = 3000;
    arrive('something that arrives while they are reading');

    const pill = await screen.findByRole('button', { name: /Jump to the latest/ });
    expect(box.scrollTop).toBe(0);

    await user.click(pill);

    await waitFor(() => expect(box.scrollTop).toBe(3000));
    expect(screen.queryByRole('button', { name: /Jump to the latest/ })).not.toBeInTheDocument();
  });

  it('lands back at the bottom when the plan is approved after scrolling away', async () => {
    const user = userEvent.setup();
    renderModal(waitingOnPlanGate());
    await screen.findByText('Friday needs your go-ahead on the plan');
    const box = thread();
    await waitFor(() => expect(box.scrollTop).toBe(2000));

    box.scrollTop = 0; // reading the ask further up
    fireEvent.scroll(box);

    await user.click(screen.getByRole('button', { name: /Looks good, go ahead/ }));

    await waitFor(() => expect(box.scrollTop).toBe(2000));
  });
});
