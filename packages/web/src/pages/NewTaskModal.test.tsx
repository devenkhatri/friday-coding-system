import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast as sonnerToast } from 'sonner';
import { NewTaskModal } from './Board';
import { emitLive } from '../live';
import { openDraftDialog } from '../assistant/draftDialog';
import type { AiDraft, Attachment, CreatedTask, ProjectDetail, RunEvent, TaskDraft } from '../api';

// The dialog toasts through sonner directly (ui.tsx's useToast), so a real
// assertion on what a press told the person needs the module mocked rather than a
// <ToastProvider> mounted just to read text out of a portal.
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  Toaster: () => null,
}));

// Filing a ticket is one flow with three states: Ask what you want, watch Friday write
// it, read what it wrote. The agent always runs in the background - the press only
// records a draft row - so the dialog follows that row rather than holding a request,
// and nothing is created until Save for later or Start working is pressed on the review.

const project: ProjectDetail = {
  project: {
    id: 7,
    name: 'Smoke',
    role: 'admin',
    auto_run: false,
    max_concurrent: 2,
    max_run_cost: 0,
    auto_approve_plans: false,
    path: '/tmp/smoke',
    prefix: null,
    default_repo_id: null,
    github_account: null,
  },
  repos: [
    {
      id: 1,
      project_id: 7,
      name: 'web',
      path: '/tmp/web',
      default_branch: 'main',
      has_remote: 0,
      full_name: null,
      clone_url: null,
      source: 'local',
      is_reference: 0,
      last_synced_at: null,
      role: null,
      role_source: 'proposed',
      consumes: [],
    },
    {
      id: 2,
      project_id: 7,
      name: 'api',
      path: '/tmp/api',
      default_branch: 'main',
      has_remote: 0,
      full_name: null,
      clone_url: null,
      source: 'local',
      is_reference: 0,
      last_synced_at: null,
      role: null,
      role_source: 'proposed',
      consumes: [],
    },
  ],
  labels: [
    { id: 10, project_id: 7, name: 'auth', color: '#f0616d' },
    { id: 11, project_id: 7, name: 'docs', color: '#3fce7c' },
  ],
  members: [],
  workflows: [
    { id: 20, name: 'Feature', description: '', source: 'builtin' },
    { id: 21, name: 'Bugfix', description: '', source: 'builtin' },
  ],
  spend: 0,
};

const improved: TaskDraft = {
  title: 'Improved title',
  description: 'Improved description',
  priority: 'P0',
  workflow_id: 21,
  repo_ids: [2],
  label_ids: [11],
};

function makeDraft(over: Partial<AiDraft> = {}): AiDraft {
  return {
    id: 3,
    project_id: 7,
    status: 'ready',
    from_scratch: true,
    input: {
      title: '',
      description: 'login breaks on expired sessions',
      priority: 'P2',
      workflow_id: 20,
      repo_ids: [1],
      label_ids: [],
    },
    draft: improved,
    error: null,
    cost_usd: 0.02,
    attachment_bucket: null,
    created_at: '2026-08-28T00:00:00.000Z',
    updated_at: '2026-08-28T00:01:00.000Z',
    last_event: null,
    ...over,
  };
}

const running = (over: Partial<AiDraft> = {}) => makeDraft({ status: 'running', draft: null, ...over });
const failed = (over: Partial<AiDraft> = {}) =>
  makeDraft({ status: 'error', draft: null, error: 'the editor failed: boom', ...over });

const bucketOf = (url: string) => new URLSearchParams(url.split('?')[1]).get('bucket');

// The row the server answers a press with carries the bucket it was staged from, so
// the dialog it lands in reaches the same files.
const bucketOfBody = (opts: { body?: string }): string | null =>
  opts.body ? ((JSON.parse(opts.body) as { attachment_bucket?: string }).attachment_bucket ?? null) : null;

let nextAttachmentId = 1;

function makeAttachment(over: Partial<Attachment> = {}): Attachment {
  return {
    id: nextAttachmentId++,
    owner_kind: 'bucket',
    owner_id: 0,
    bucket: 'b-test',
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

// `ok: false` makes the improve endpoint fail so the "nothing was lost" paths show.
// Attachments are held in a per-bucket store rather than answered with a blank list,
// so a form that reopens on a bucket it uploaded to earlier gets its files back -
// which is exactly what a browser talking to the real server would see. `held` seeds
// the store with files already uploaded against a bucket token, which is the state a
// draft that was generated with attachments leaves behind.
function installFetchMock(improveOk = true, held: Record<string, Attachment[]> = {}) {
  const store: Record<string, Attachment[]> = { ...held };
  let nextId = 1;
  const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
    const method = opts.method ?? 'GET';
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (url === '/api/projects/7/tasks/improve') {
      if (!improveOk) return json({ error: 'the editor failed: boom' }, 400);
      return json(running({ id: 4, attachment_bucket: bucketOfBody(opts) }), 202);
    }
    if (url === '/api/projects/7/tasks') {
      const body = JSON.parse(opts.body) as { start?: boolean };
      // run_ids is only in the answer when the request asked to start it, same as
      // the real POST /projects/:id/tasks contract (packages/shared/src/api.ts).
      return json({ id: 99, task_number: 12, spec_version: 1, ...body, ...(body.start ? { run_ids: [1] } : {}) });
    }
    if (url.startsWith('/api/task-drafts/')) return json({ ok: true });
    if (url.startsWith('/api/attachments') && method === 'GET') {
      return json({ attachments: store[bucketOf(url) ?? ''] ?? [] });
    }
    if (url.startsWith('/api/attachments') && method === 'POST') {
      const bucket = bucketOf(url) ?? undefined;
      const saved = makeAttachment({
        id: nextId++,
        bucket,
        filename: opts.headers['x-filename'],
        media_type: opts.headers['Content-Type'],
      });
      (store[bucket ?? ''] ??= []).push(saved);
      return json(saved);
    }
    if (url.startsWith('/api/attachments/') && method === 'DELETE') return json({ ok: true });
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const bodyOf = (fetchMock: ReturnType<typeof installFetchMock>, url: string) =>
  JSON.parse(fetchMock.mock.calls.find(c => c[0] === url)![1].body);

const called = (fetchMock: ReturnType<typeof installFetchMock>, url: string, method = 'POST') =>
  fetchMock.mock.calls.some(c => c[0] === url && (c[1]?.method ?? 'GET') === method);

function renderModal(
  opts: {
    onClose?: () => void;
    source?: AiDraft;
    open?: boolean;
    parentId?: number;
    siblings?: { id: number; title: string }[];
    onDrafting?: (draft: AiDraft) => void;
    onDiscardSource?: () => void;
    onCreated?: (t: CreatedTask, info: { started: boolean }) => void;
    project?: ProjectDetail;
    seed?: TaskDraft;
  } = {},
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // Board.tsx keys NewTaskModal by `draftSource ? `draft-${id}` : 'new'`, precisely so
  // a draft that finishes in place does not remount (edits survive) while the first
  // "Generate with AI" - which hands the dialog its first source - does remount it
  // under a new key. Mirrored here so a test that flips a value on Ask and then calls
  // showSource() with a draft exercises the same remount the board actually does.
  const ui = (source: AiDraft | null) => (
    <QueryClientProvider client={qc}>
      <NewTaskModal
        key={source ? `draft-${source.id}` : 'new'}
        open={opts.open ?? true}
        onClose={opts.onClose ?? (() => {})}
        project={opts.project ?? project}
        source={source}
        seed={opts.seed}
        parentId={opts.parentId}
        siblings={opts.siblings}
        onDrafting={opts.onDrafting}
        onDiscardSource={opts.onDiscardSource}
        onCreated={opts.onCreated}
      />
    </QueryClientProvider>
  );
  const view = render(ui(opts.source ?? null));
  // The board hands the dialog the live draft row, so this is how a draft finishing
  // while the dialog is open reaches it.
  return { ...view, showSource: (source: AiDraft) => view.rerender(ui(source)) };
}

const askBox = () => screen.getByRole('textbox', { name: /What do you want done/ });
const generateButton = () => screen.getByRole('button', { name: /Generate with AI/ });
const improveButton = () => screen.getByRole('button', { name: /Improve with AI/ });
// The review's old single "Create task" button is now two: Save for later (create,
// leave it in Backlog) and Start working (create and run it). Most of the tests
// below only care about the plain-create half, so they use saveButton.
const saveButton = () => screen.getByRole('button', { name: /Save for later|Saving\.\.\./ });
// One of the Autopilot setting's three chips: Follow, On or Off.
const autopilotChip = (name: 'Follow' | 'On' | 'Off') =>
  within(screen.getByRole('group', { name: 'Autopilot' })).getByRole('button', { name });
const startButton = () => screen.getByRole('button', { name: /Start working|Starting\.\.\./ });
const titleBox = () => screen.getByRole('textbox', { name: 'Title' });
const descriptionEditor = () => screen.getByRole('textbox', { name: 'Description' });
const writeItMyselfButton = () => screen.getByRole('button', { name: 'Write it myself' });
// The dialog's own frame has an X labelled Close; the one with the word on it is the
// footer button that leaves the agent writing.
const footerCloseButton = () => screen.getAllByRole('button', { name: 'Close' }).find(b => b.textContent === 'Close')!;
const moreOptionsButton = () => screen.getByRole('button', { name: 'More options' });
const emitDraftEvent = (draftId: number, event: RunEvent) =>
  emitLive({ type: 'draft_event', draft_id: draftId, project_id: 7, event });

const storedDraft = (name: string, parent = 'root') =>
  localStorage.getItem(`friday.draft.task-new:7:${parent}:${name}`);

const resetBetweenTests = () => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // The dialog persists blank drafts to localStorage, keyed by project id; every test
  // here reuses project 7, so a leftover draft would bleed into the next.
  localStorage.clear();
};

// One box, one question. No mode to pick before anything is typed.
describe('New task dialog - Ask', () => {
  afterEach(resetBetweenTests);

  it('opens on the one question, with nothing to choose between first', () => {
    installFetchMock();
    renderModal();

    expect(askBox()).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    // Nothing has been drafted, so there is nothing to review or create.
    expect(screen.queryByRole('button', { name: /Save for later/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start working/ })).not.toBeInTheDocument();
    expect(generateButton()).toBeDisabled();
  });

  // The point of the whole flow: the press starts an agent and keeps the person with
  // the ticket, rather than dropping them back on the board to wait.
  it('hands the words to an agent and stays open on what it is writing', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const onClose = vi.fn();
    const onDrafting = vi.fn();
    renderModal({ onClose, onDrafting });

    await user.type(askBox(), 'login breaks on expired sessions');
    expect(generateButton()).toBeEnabled();
    await user.click(generateButton());

    await waitFor(() => expect(onDrafting).toHaveBeenCalled());
    expect(bodyOf(fetchMock, '/api/projects/7/tasks/improve')).toMatchObject({
      title: '',
      description: 'login breaks on expired sessions',
      priority: 'P2',
      workflow_id: 20,
      repo_ids: [],
      label_ids: [],
      from_scratch: true,
    });
    // Files can be attached before the ticket exists, so the draft carries the token
    // they were uploaded against.
    expect(bodyOf(fetchMock, '/api/projects/7/tasks/improve').attachment_bucket).toEqual(expect.any(String));
    // The row the server answered with is what the board makes this dialog's source.
    expect((onDrafting.mock.calls[0][0] as AiDraft).id).toBe(4);
    // The words live on that row now, so the blank copy is spent.
    expect(storedDraft('description')).toBeNull();
    // The agent only ever proposes; the ticket is created from the review later.
    expect(called(fetchMock, '/api/projects/7/tasks')).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  }, 15000);

  it('keeps the words on screen when the editor refuses', async () => {
    const user = userEvent.setup();
    installFetchMock(false);
    const onDrafting = vi.fn();
    renderModal({ onDrafting });

    await user.type(askBox(), 'login breaks on expired sessions');
    await user.click(generateButton());

    await waitFor(() => expect(generateButton()).toBeEnabled());
    expect(onDrafting).not.toHaveBeenCalled();
    expect(askBox()).toHaveValue('login breaks on expired sessions');
  }, 15000);

  it('hands the words to the review, editor open, for someone who would rather write it', async () => {
    const user = userEvent.setup();
    installFetchMock();
    renderModal();

    await user.type(askBox(), 'login breaks on expired sessions');
    await user.click(writeItMyselfButton());

    expect(screen.getByText(/Write the gist/)).toBeInTheDocument();
    expect(titleBox()).toHaveValue('');
    expect(descriptionEditor()).toHaveValue('login breaks on expired sessions');
    expect(saveButton()).toBeDisabled();
    expect(startButton()).toBeDisabled();
  }, 15000);

  // Task #133: the switch is now also on the first screen, so a person can decide
  // hands-off before a draft exists at all, not only once one comes back for review.
  it('offers the Autopilot setting on the first screen, following the project by default', () => {
    installFetchMock();
    renderModal();

    expect(autopilotChip('Follow')).toHaveAttribute('aria-pressed', 'true');
    expect(autopilotChip('On')).toHaveAttribute('aria-pressed', 'false');
    expect(autopilotChip('Off')).toHaveAttribute('aria-pressed', 'false');
  });

  it('carries the switch flipped on Ask through to Start working after writing it myself', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal();

    await user.click(autopilotChip('On'));
    await user.type(askBox(), 'login broken');
    await user.click(writeItMyselfButton());

    // Still on, unchanged by moving to the review.
    expect(autopilotChip('On')).toHaveAttribute('aria-pressed', 'true');
    await user.type(titleBox(), 'Send expired sessions back to login');
    await user.click(screen.getByRole('button', { name: /Start on Autopilot/ }));

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({ autopilot: true, start: true });
  }, 15000);

  it('carries the switch flipped on Ask through Generate with AI into the review', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const onDrafting = vi.fn();
    const view = renderModal({ onDrafting });

    await user.click(autopilotChip('On'));
    await user.type(askBox(), 'login breaks on expired sessions');
    await user.click(generateButton());

    await waitFor(() => expect(onDrafting).toHaveBeenCalled());
    // The board hands this same dialog the finished draft as its live source.
    view.showSource(makeDraft());
    expect(autopilotChip('On')).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: /Start on Autopilot/ }));

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({ autopilot: true, start: true });
  }, 15000);
});

// The wait. The draft row belongs to the server, so the dialog is a window onto it:
// it narrates the same live steps the board's row does and follows the row's state.
describe('New task dialog - Drafting', () => {
  afterEach(resetBetweenTests);

  it('narrates the agent, and moves itself to the review when the ticket lands', async () => {
    installFetchMock();
    const view = renderModal({
      source: running({ last_event: { type: 'tool', name: 'Read', detail: 'src/auth.ts' } }),
    });

    expect(screen.getByText('Friday is writing your ticket')).toBeInTheDocument();
    // The step the server recorded shows straight away, which is what a dialog opened
    // from the board mid-draft sees; the stream takes over from there.
    expect(screen.getByText('Reading src/auth.ts')).toBeInTheDocument();
    expect(screen.getByText('login breaks on expired sessions')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save for later/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start working/ })).not.toBeInTheDocument();

    act(() => emitDraftEvent(3, { type: 'text', text: 'Checking how sessions expire' }));
    expect(await screen.findByText('Checking how sessions expire')).toBeInTheDocument();
    // Another draft's activity must not land in this dialog.
    act(() => emitDraftEvent(99, { type: 'tool', name: 'Read', detail: 'src/other.ts' }));
    expect(screen.queryByText('Reading src/other.ts')).not.toBeInTheDocument();

    // The board hands over the same row, now finished.
    view.showSource(makeDraft());
    expect(titleBox()).toHaveValue('Improved title');
    expect(screen.getByText('Improved description')).toBeInTheDocument();
    expect(saveButton()).toBeEnabled();
  });

  it('gives the words and the files back when the draft is stopped', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const onDiscardSource = vi.fn();
    renderModal({ source: running({ attachment_bucket: 'b-kept' }), onDiscardSource });

    await user.click(screen.getByRole('button', { name: 'Stop' }));

    await waitFor(() => expect(called(fetchMock, '/api/task-drafts/3', 'DELETE')).toBe(true));
    expect(onDiscardSource).toHaveBeenCalled();
    // The blank dialog that replaces this one reads exactly these keys at mount.
    expect(storedDraft('description')).toBe('login breaks on expired sessions');
    expect(storedDraft('bucket')).toBe('b-kept');
  });

  it('leaves the agent to it when the dialog is closed', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const onClose = vi.fn();
    renderModal({ source: running(), onClose });

    await user.click(footerCloseButton());

    expect(onClose).toHaveBeenCalled();
    expect(called(fetchMock, '/api/task-drafts/3', 'DELETE')).toBe(false);
  });

  it('shows why a draft failed and retries it against the same words and files', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const onDrafting = vi.fn();
    renderModal({ source: failed({ attachment_bucket: 'b-kept' }), onDrafting });

    expect(screen.getByText(/the editor failed: boom/)).toBeInTheDocument();
    expect(screen.getByText('login breaks on expired sessions')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(onDrafting).toHaveBeenCalled());
    expect(bodyOf(fetchMock, '/api/projects/7/tasks/improve')).toMatchObject({
      description: 'login breaks on expired sessions',
      from_scratch: true,
      attachment_bucket: 'b-kept',
    });
    // Retrying supersedes the row it came from, so one intent is never two drafts.
    expect(called(fetchMock, '/api/task-drafts/3', 'DELETE')).toBe(true);
  });

  it('hands a failed draft to the review when the person would rather write it', async () => {
    const user = userEvent.setup();
    installFetchMock();
    renderModal({ source: failed() });

    await user.click(writeItMyselfButton());

    expect(descriptionEditor()).toHaveValue('login breaks on expired sessions');
    expect(screen.getByText(/Write the gist/)).toBeInTheDocument();
  });
});

// The ticket, before it exists: what Friday wrote, read as a document, with only the
// three fields worth a second look on the way past.
describe('New task dialog - Review', () => {
  afterEach(resetBetweenTests);

  it('opens on the ticket as a document, with the raw text one press away', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ source: makeDraft({ draft: { ...improved, description: '# Spec\n\nDo the thing.' } }) });

    expect(screen.getByText(/Friday drafted this from your words/)).toBeInTheDocument();
    // Rendered, not raw: there is no editor on screen until Edit is pressed.
    expect(screen.queryByRole('textbox', { name: 'Description' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Spec' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(descriptionEditor()).toHaveValue('# Spec\n\nDo the thing.');
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('textbox', { name: 'Description' })).not.toBeInTheDocument();

    await user.click(saveButton());
    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({ description: '# Spec\n\nDo the thing.' });
  }, 15000);

  it('shows what Friday chose in two fields, and repositories among everything else under More options', async () => {
    const user = userEvent.setup();
    installFetchMock();
    renderModal({ source: makeDraft() });

    expect(screen.getByRole('combobox', { name: 'Workflow' })).toHaveTextContent('Bugfix');
    expect(screen.getByRole('combobox', { name: 'Priority' })).toHaveTextContent('P0');
    // Repository moved out of the compact row entirely; it is not a select any more.
    expect(screen.queryByRole('combobox', { name: 'Repository' })).not.toBeInTheDocument();

    // Nobody fills these in on the way to a first run, so they start folded away.
    expect(moreOptionsButton()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('combobox', { name: 'Assignee' })).not.toBeInTheDocument();
    expect(screen.queryByText('api')).not.toBeInTheDocument();

    await user.click(moreOptionsButton());
    expect(moreOptionsButton()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('combobox', { name: 'Assignee' })).toBeInTheDocument();
    expect(screen.getByText('auth')).toBeInTheDocument();
    // The draft attached the api repository, so its chip shows as picked. The chips
    // sit inside a Field, whose wrapping <label> makes every button's accessible
    // name absorb the whole field's text, so this reads the chip by its own text
    // rather than by role and name.
    expect(screen.getByText('api')).toHaveClass('bg-accent');
  });

  it('shows every attached repository picked among the chips when the ticket is on more than one', async () => {
    const user = userEvent.setup();
    installFetchMock();
    renderModal({ source: makeDraft({ draft: { ...improved, repo_ids: [1, 2] } }) });

    await user.click(moreOptionsButton());
    expect(screen.getByText('web')).toHaveClass('bg-accent');
    expect(screen.getByText('api')).toHaveClass('bg-accent');
  });

  it('falls back to the project default workflow when the draft picked none', () => {
    installFetchMock();
    renderModal({
      source: makeDraft({ draft: { ...improved, workflow_id: null, repo_ids: [] } }),
      project: { ...project, project: { ...project.project, default_workflow_id: 21 } },
    });

    expect(screen.getByRole('combobox', { name: 'Workflow' })).toHaveTextContent('Bugfix');
  });

  it('falls back to the first workflow when the project has no default either', () => {
    installFetchMock();
    renderModal({ source: makeDraft({ draft: { ...improved, workflow_id: null } }) });

    expect(screen.getByRole('combobox', { name: 'Workflow' })).toHaveTextContent('Feature');
  });

  it('files the ticket with everything on screen, and retires the draft', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ source: makeDraft({ attachment_bucket: 'b-kept' }) });

    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({
      title: 'Improved title',
      description: 'Improved description',
      priority: 'P0',
      assignee_id: null,
      workflow_id: 21,
      repo_ids: [2],
      label_ids: [11],
      parent_id: null,
      attachment_bucket: 'b-kept',
      // The words are the agent's, so the spec's v1 says so.
      spec_source: 'improve',
    });
    // Save for later never starts anything.
    expect(bodyOf(fetchMock, '/api/projects/7/tasks').start).toBeUndefined();
    // The proposal is a real ticket now, so it stops sitting on the board as a draft.
    expect(called(fetchMock, '/api/task-drafts/3', 'DELETE')).toBe(true);
  });

  // docs/workflow-simplification-plan.md, Phase 3: the drafter proposes how much
  // thinking the ticket is worth, with one line saying why. The chip is prefilled
  // from the draft, the reason is on screen, and both are the person's to change
  // before anything is created.
  it('prefills the effort level from the draft, shows its reason, and files whichever chip is pressed', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({
      source: makeDraft({
        draft: {
          ...improved,
          effort_level: 'deep',
          effort_reason: 'It spans the queue, the sweep and the board.',
        },
      }),
    });

    expect(screen.getByRole('button', { name: 'deep' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('It spans the queue, the sweep and the board.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'light' }));
    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({ effort_level: 'light' });
  });

  it('files a draft that proposed no level as standard', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ source: makeDraft() });

    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({ effort_level: 'standard' });
  });
  it('offers Dynamic (no workflow) alongside the project workflows, and files a ticket with it', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ source: makeDraft({ attachment_bucket: 'b-kept' }) });

    await user.click(screen.getByRole('combobox', { name: 'Workflow' }));
    await user.click(await screen.findByRole('option', { name: 'Dynamic (no workflow)' }));
    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({ workflow_id: null });
  });

  it('does not offer the Video workflow, and a draft that picked it lands on the default one with Autopilot off', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const withVideo: ProjectDetail = {
      ...project,
      workflows: [...project.workflows, { id: 22, name: 'Video', description: '', source: 'builtin', target: 'video' }],
    };
    renderModal({ source: makeDraft({ draft: { ...improved, workflow_id: 22 } }), project: withVideo });

    expect(screen.getByRole('combobox', { name: 'Workflow' })).toHaveTextContent('Feature');
    await user.click(screen.getByRole('combobox', { name: 'Workflow' }));
    expect(await screen.findByRole('option', { name: 'Bugfix' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Video' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');

    await user.click(saveButton());
    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({ workflow_id: 20 });
  });

  it('files a hand-written ticket as words the person wrote, not the agent', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal();

    await user.type(askBox(), 'login broken');
    await user.click(writeItMyselfButton());
    await user.type(titleBox(), 'Send expired sessions back to login');
    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({
      title: 'Send expired sessions back to login',
      description: 'login broken',
    });
    expect(bodyOf(fetchMock, '/api/projects/7/tasks').spec_source).toBeUndefined();
  }, 15000);

  it('sends a rewrite back to the agent rather than creating anything', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const onDrafting = vi.fn();
    renderModal({ source: makeDraft(), onDrafting });

    await user.click(improveButton());

    await waitFor(() => expect(onDrafting).toHaveBeenCalled());
    expect(bodyOf(fetchMock, '/api/projects/7/tasks/improve')).toMatchObject({
      title: 'Improved title',
      description: 'Improved description',
      from_scratch: false,
    });
    expect(called(fetchMock, '/api/projects/7/tasks')).toBe(false);
  });

  // Task #104: an inline note on the drafted spec, so a specific complaint ("too
  // long", "drop the file names") does not require rewriting the whole description
  // by hand before pressing Improve with AI again.
  it('sends a typed note along with a redraft, on the AI-drafted spec only', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const onDrafting = vi.fn();
    renderModal({ source: makeDraft(), onDrafting });

    const box = screen.getByRole('textbox', { name: 'What should be different' });
    expect(screen.getByRole('button', { name: /Redraft/ })).toBeDisabled();

    await user.type(box, 'Make the title shorter');
    await user.click(screen.getByRole('button', { name: /Redraft/ }));

    await waitFor(() => expect(onDrafting).toHaveBeenCalled());
    expect(bodyOf(fetchMock, '/api/projects/7/tasks/improve')).toMatchObject({
      title: 'Improved title',
      description: 'Improved description',
      feedback: 'Make the title shorter',
    });
  });

  it('has no redraft note on a hand-written ticket - there is nothing drafted to react to', async () => {
    const user = userEvent.setup();
    installFetchMock();
    renderModal();

    await user.type(askBox(), 'login broken');
    await user.click(writeItMyselfButton());

    expect(screen.queryByRole('textbox', { name: 'What should be different' })).not.toBeInTheDocument();
  });
});

// Phase 3a of the product-tasks plan: repositories are Friday's concern, not asked
// for up front. The chip picker starts empty no matter what the project's default
// is, and its own hint says what happens when nobody chooses: the project's default
// when it has one, or "Friday decides" when it has several and none is marked default.
describe('New task dialog - repositories default to nothing', () => {
  afterEach(resetBetweenTests);

  it('posts no repositories when nothing is picked', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal();

    await user.type(askBox(), 'login broken');
    await user.click(writeItMyselfButton());
    await user.type(titleBox(), 'Send expired sessions back to login');
    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks').repo_ids).toEqual([]);
  }, 15000);

  it('posts exactly the repositories picked as chips', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal();

    await user.type(askBox(), 'login broken');
    await user.click(writeItMyselfButton());
    await user.type(titleBox(), 'Send expired sessions back to login');
    await user.click(moreOptionsButton());
    await user.click(screen.getByText('web'));
    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks').repo_ids).toEqual([1]);
  }, 15000);

  it('shows the project default as the fallback when nothing is picked', async () => {
    const user = userEvent.setup();
    installFetchMock();
    renderModal({ project: { ...project, project: { ...project.project, default_repo_id: 1 } } });

    await user.type(askBox(), 'login broken');
    await user.click(writeItMyselfButton());
    await user.click(moreOptionsButton());

    expect(
      screen.getByText('Runs on web, the project default, when the workflow needs a repository.'),
    ).toBeInTheDocument();
  });

  it('says Friday decides when the project has several repositories and no default', async () => {
    const user = userEvent.setup();
    installFetchMock();
    renderModal();

    await user.type(askBox(), 'login broken');
    await user.click(writeItMyselfButton());
    await user.click(moreOptionsButton());

    expect(screen.getByText('Friday decides in the first stage.')).toBeInTheDocument();
  });
});

// Product tasks plan, Phase 5a: a subtask can wait on a sibling under the same
// parent, picked as chips exactly like Repositories - siblings only ever arrive
// on a subtask dialog (TaskModal passes its task's own subtasks), so a plain new
// task never sees the field at all.
describe('New task dialog - subtask "Waits for" siblings', () => {
  afterEach(resetBetweenTests);

  const siblings = [
    { id: 10, title: 'Add the schema' },
    { id: 11, title: 'Wire the queue' },
  ];

  it('shows no Waits for field on a plain new task, or a subtask with no siblings yet', async () => {
    const user = userEvent.setup();
    installFetchMock();
    renderModal();
    await user.type(askBox(), 'login broken');
    await user.click(writeItMyselfButton());
    await user.click(moreOptionsButton());
    expect(screen.queryByText('Waits for')).not.toBeInTheDocument();

    cleanup();
    renderModal({ parentId: 5, siblings: [] });
    await user.type(askBox(), 'login broken');
    await user.click(writeItMyselfButton());
    await user.click(moreOptionsButton());
    expect(screen.queryByText('Waits for')).not.toBeInTheDocument();
  });

  it('offers every existing sibling as a chip once there is at least one', async () => {
    const user = userEvent.setup();
    installFetchMock();
    renderModal({ parentId: 5, siblings });
    await user.type(askBox(), 'login broken');
    await user.click(writeItMyselfButton());
    await user.click(moreOptionsButton());

    expect(screen.getByText('Waits for')).toBeInTheDocument();
    expect(screen.getByText('Add the schema')).toBeInTheDocument();
    expect(screen.getByText('Wire the queue')).toBeInTheDocument();
  });

  it('posts the ids of exactly the siblings picked as chips, as depends_on', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ parentId: 5, siblings });

    await user.type(askBox(), 'login broken');
    await user.click(writeItMyselfButton());
    await user.type(titleBox(), 'Send expired sessions back to login');
    await user.click(moreOptionsButton());
    await user.click(screen.getByText('Add the schema'));
    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks').depends_on).toEqual([10]);
  }, 15000);

  it('posts an empty depends_on when nothing is picked, and un-picks a chip clicked again', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ parentId: 5, siblings });

    await user.type(askBox(), 'login broken');
    await user.click(writeItMyselfButton());
    await user.type(titleBox(), 'Send expired sessions back to login');
    await user.click(moreOptionsButton());
    await user.click(screen.getByText('Add the schema'));
    await user.click(screen.getByText('Add the schema'));
    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks').depends_on).toEqual([]);
  }, 15000);
});

// Step 3 of the task-creation plan: the review's primary press both creates the
// ticket and starts it, so a person never has to find the play button afterwards.
describe('New task dialog - Start working', () => {
  afterEach(resetBetweenTests);

  it('creates the task started, toasts its id, and tells the caller it started', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const onCreated = vi.fn();
    renderModal({ source: makeDraft({ attachment_bucket: 'b-kept' }), onCreated });

    await user.click(startButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({
      title: 'Improved title',
      description: 'Improved description',
      priority: 'P0',
      workflow_id: 21,
      repo_ids: [2],
      label_ids: [11],
      parent_id: null,
      attachment_bucket: 'b-kept',
      spec_source: 'improve',
      start: true,
    });
    expect(sonnerToast).toHaveBeenCalledWith('#12 started', expect.anything());
    await waitFor(() =>
      expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 99, run_ids: [1] }), { started: true }),
    );
  });

  it('creates the task without starting it when Save for later is pressed, and tells the caller so', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const onCreated = vi.fn();
    renderModal({ source: makeDraft(), onCreated });

    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks').start).toBeUndefined();
    expect(sonnerToast).toHaveBeenCalledWith(
      'Saved to Backlog. Press play on it whenever you are ready.',
      expect.anything(),
    );
    await waitFor(() =>
      expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 99 }), { started: false }),
    );
  });

  // Task #122: the Autopilot switch, off by default, rides on the create
  // request; on, the primary press reads as what it now does.
  it('sends autopilot: null by default (follow), and does not change the primary button', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ source: makeDraft() });

    expect(autopilotChip('Follow')).toHaveAttribute('aria-pressed', 'true');
    await user.click(startButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({ autopilot: null, start: true });
  });

  it('turns Start working into Start on Autopilot and sends autopilot: true when the switch is on', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ source: makeDraft() });

    await user.click(autopilotChip('On'));
    expect(autopilotChip('On')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: /Start working/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Start on Autopilot/ }));

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({ autopilot: true, start: true });
    expect(sonnerToast).toHaveBeenCalledWith('#12 started', expect.anything());
  });

  it('keeps the switch on a ticket saved for later, so whoever presses play gets Autopilot', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ source: makeDraft() });

    await user.click(autopilotChip('On'));
    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    const body = bodyOf(fetchMock, '/api/projects/7/tasks');
    expect(body.autopilot).toBe(true);
    expect(body.start).toBeUndefined();
  });

  it('sends autopilot: false when Off is chosen, and Start working stays plain on a project that is on Autopilot', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ source: makeDraft(), project: { ...project, project: { ...project.project, autopilot: true } } });

    // Following a project on Autopilot, the primary press is the Autopilot one.
    expect(screen.getByRole('button', { name: /Start on Autopilot/ })).toBeInTheDocument();
    await user.click(autopilotChip('Off'));
    expect(screen.queryByRole('button', { name: /Start on Autopilot/ })).not.toBeInTheDocument();
    await user.click(startButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({ autopilot: false, start: true });
  });

  it('says nothing is driving a task that follows a project whose Autopilot the breaker paused', () => {
    installFetchMock();
    renderModal({
      source: makeDraft(),
      project: {
        ...project,
        project: { ...project.project, autopilot: true, autopilot_paused_reason: 'Three tasks in a row parked.' },
      },
    });

    expect(screen.getByText(/Autopilot is paused on this project: Three tasks in a row parked./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start on Autopilot/ })).not.toBeInTheDocument();
  });

  it('disables Start working, with the reason, when the project has no repository', () => {
    installFetchMock();
    renderModal({
      source: makeDraft({ draft: { ...improved, repo_ids: [] } }),
      project: { ...project, repos: [] },
    });

    expect(startButton()).toBeDisabled();
    expect(startButton()).toHaveAttribute('title', 'Add a repository to the project first');
    // Backlog is still reachable even with nowhere to run yet.
    expect(saveButton()).toBeEnabled();
  });

  it('does not disable Start working when the project has no workflows - Dynamic always works', () => {
    installFetchMock();
    renderModal({
      source: makeDraft({ draft: { ...improved, workflow_id: null } }),
      project: { ...project, workflows: [] },
    });

    expect(startButton()).toBeEnabled();
  });

  it('asks before starting a task on more than one repository, and does nothing when refused', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderModal({ source: makeDraft({ draft: { ...improved, repo_ids: [1, 2] } }) });

    await user.click(startButton());

    expect(confirmSpy).toHaveBeenCalled();
    expect(called(fetchMock, '/api/projects/7/tasks')).toBe(false);
  });
});

// Task #46: a ticket being drafted can be thrown away or filed by voice. The dialog
// registers its own Close and Create while it is open, so the spoken command runs the
// very same code the two buttons do - nothing reaches into the DOM or the API behind it.
describe('New task dialog - what the assistant can press', () => {
  afterEach(resetBetweenTests);

  it('offers nothing while the dialog is shut', () => {
    installFetchMock();
    renderModal({ open: false, source: makeDraft() });
    expect(openDraftDialog()).toBe(null);
  });

  it('closes without saving anything when the assistant discards the draft', () => {
    const fetchMock = installFetchMock();
    const onClose = vi.fn();
    renderModal({ onClose, source: makeDraft() });

    expect(openDraftDialog()?.draftId).toBe(3);
    openDraftDialog()!.close();

    expect(onClose).toHaveBeenCalled();
    // The draft row is the server's to delete, and no ticket was filed on the way out.
    expect(called(fetchMock, '/api/projects/7/tasks')).toBe(false);
    expect(called(fetchMock, '/api/task-drafts/3', 'DELETE')).toBe(false);
  });

  it('files the ticket with the edits typed since it opened when the assistant confirms it', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ source: makeDraft() });

    const title = titleBox();
    await user.clear(title);
    await user.type(title, 'Improved title, but shorter');
    openDraftDialog()!.create();

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks')).toMatchObject({ title: 'Improved title, but shorter' });
    // Voice always means "create it", never "and start it" - starting is its own
    // assistant action once the ticket exists.
    expect(bodyOf(fetchMock, '/api/projects/7/tasks').start).toBeUndefined();
    // Same as pressing Create by hand: the draft stops sitting on the board.
    await waitFor(() => expect(called(fetchMock, '/api/task-drafts/3', 'DELETE')).toBe(true));
  }, 15000);

  // "Create it" said out loud before anything has been drafted is a misunderstanding,
  // not an instruction to file the empty ticket that is on screen.
  it('creates nothing while there is still nothing to create', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal();

    await user.type(askBox(), 'login breaks on expired sessions');
    openDraftDialog()!.create();

    await waitFor(() => expect(askBox()).toHaveValue('login breaks on expired sessions'));
    expect(called(fetchMock, '/api/projects/7/tasks')).toBe(false);
  }, 15000);

  it('is a blank dialog with no draft behind it when the person started one themselves', () => {
    installFetchMock();
    renderModal();
    expect(openDraftDialog()?.draftId).toBe(null);
  });
});

// Task #74: what was typed into a blank ticket must survive the dialog closing -
// switching projects, navigating away, even a reload - so it is backed by
// localStorage rather than component state.
describe('New task dialog - draft persistence', () => {
  afterEach(resetBetweenTests);

  it('keeps what was typed after the dialog unmounts and a fresh one mounts in its place', async () => {
    const user = userEvent.setup();
    installFetchMock();
    const first = renderModal();
    await user.type(askBox(), 'expired sessions');
    await user.click(writeItMyselfButton());
    await user.type(titleBox(), 'login broken');
    first.unmount();

    renderModal();
    expect(askBox()).toHaveValue('expired sessions');
    await user.click(writeItMyselfButton());
    expect(titleBox()).toHaveValue('login broken');
    expect(descriptionEditor()).toHaveValue('expired sessions');
  }, 15000);

  it('clears the draft once the ticket is created, so the next dialog opens blank', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const first = renderModal();
    await user.type(askBox(), 'expired sessions');
    await user.click(writeItMyselfButton());
    await user.type(titleBox(), 'login broken');
    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    first.unmount();

    renderModal();
    expect(askBox()).toHaveValue('');
  }, 15000);

  it('keeps drafts for different parent tasks (subtasks) separate', async () => {
    const user = userEvent.setup();
    installFetchMock();
    const first = renderModal({ parentId: 5 });
    await user.type(askBox(), 'subtask draft');
    first.unmount();

    // The root "new task" draft (no parentId) does not see the subtask's text...
    const rootModal = renderModal();
    expect(askBox()).toHaveValue('');
    rootModal.unmount();

    // ...but reopening the same subtask restores it from its own key.
    renderModal({ parentId: 5 });
    expect(askBox()).toHaveValue('subtask draft');
  }, 15000);
});

// Task #81 and #92: a file dropped in before the ticket exists has to ride the same
// bucket token the ticket is ultimately filed with, through the agent and back -
// otherwise the attachment is decorative and orphaned.
const uploadCall = (fetchMock: ReturnType<typeof installFetchMock>) =>
  fetchMock.mock.calls.find(c => c[0].startsWith('/api/attachments') && c[1]?.method === 'POST');

describe('New task dialog - attachments survive the round trip', () => {
  afterEach(resetBetweenTests);

  it('generates the draft against the bucket a pasted screenshot landed in', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ onDrafting: vi.fn() });

    await user.type(askBox(), 'login breaks on expired sessions');
    const file = new File(['binary'], 'screenshot.png', { type: 'image/png' });
    fireEvent.paste(askBox(), { clipboardData: { files: [file] } });

    await screen.findByAltText('screenshot.png');
    const upload = uploadCall(fetchMock)!;
    expect(upload[0]).toMatch(/^\/api\/attachments\?owner_kind=bucket&bucket=/);
    const bucket = bucketOf(upload[0]);

    await user.click(generateButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks/improve')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks/improve').attachment_bucket).toBe(bucket);
  }, 15000);

  it('keeps a pasted screenshot on the ticket when the AI draft comes back for review', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const first = renderModal({ onDrafting: vi.fn() });

    await user.type(askBox(), 'login breaks on expired sessions');
    fireEvent.paste(askBox(), {
      clipboardData: { files: [new File(['binary'], 'screenshot.png', { type: 'image/png' })] },
    });
    await screen.findByAltText('screenshot.png');
    const bucket = bucketOf(uploadCall(fetchMock)![0])!;

    await user.click(generateButton());
    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks/improve')).toBe(true));
    first.unmount();

    // The board reopens the finished draft in a fresh dialog, keyed by its id.
    renderModal({ source: makeDraft({ attachment_bucket: bucket }) });

    // The screenshot is still part of the ticket being reviewed...
    expect(await screen.findByAltText('screenshot.png')).toBeInTheDocument();

    await user.click(saveButton());
    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    // ...and the ticket is filed against the token it was uploaded to, so the server
    // re-owns it to the new task.
    expect(bodyOf(fetchMock, '/api/projects/7/tasks').attachment_bucket).toBe(bucket);
  }, 15000);

  it('keeps a file attached to a blank draft when the dialog is reopened', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const first = renderModal();

    await user.type(askBox(), 'login broken');
    fireEvent.drop(askBox(), {
      dataTransfer: { files: [new File(['%PDF-1.4'], 'spec.pdf', { type: 'application/pdf' })] },
    });
    await screen.findByText('spec.pdf');
    const bucket = bucketOf(uploadCall(fetchMock)![0])!;
    first.unmount();

    renderModal();
    // What was typed comes back, so what was attached has to as well.
    expect(askBox()).toHaveValue('login broken');
    expect(await screen.findByText('spec.pdf')).toBeInTheDocument();

    await user.click(writeItMyselfButton());
    await user.type(titleBox(), 'login broken');
    await user.click(saveButton());
    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks').attachment_bucket).toBe(bucket);
  }, 15000);

  // The control: with no agent in the middle, one dialog files what it uploaded.
  it('files a hand-written ticket against the bucket it uploaded to', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal();

    await user.type(askBox(), 'login broken');
    await user.click(writeItMyselfButton());
    await user.type(titleBox(), 'login broken');
    fireEvent.drop(descriptionEditor(), {
      dataTransfer: { files: [new File(['%PDF-1.4'], 'spec.pdf', { type: 'application/pdf' })] },
    });
    await screen.findByText('spec.pdf');
    const bucket = bucketOf(uploadCall(fetchMock)![0])!;

    await user.click(saveButton());
    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks').attachment_bucket).toBe(bucket);
  }, 15000);

  // Task #88: a failed draft hands back the words that were typed. It must hand back
  // the files that were uploaded with them too - otherwise every retry silently starts
  // from no documents, and the ticket that is eventually filed has none either.
  const kept = () => [makeAttachment({ bucket: 'b-kept', filename: 'spec.pdf', media_type: 'application/pdf' })];

  it('still shows the documents that were attached before the draft failed', async () => {
    installFetchMock(true, { 'b-kept': kept() });
    renderModal({ source: failed({ attachment_bucket: 'b-kept' }) });

    expect(await screen.findByText('spec.pdf')).toBeInTheDocument();
  });

  it('files the ticket with the same bucket when the retry is skipped and it is written by hand', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock(true, { 'b-kept': kept() });
    renderModal({ source: failed({ attachment_bucket: 'b-kept' }) });

    await user.click(writeItMyselfButton());
    await user.type(titleBox(), 'login broken');
    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks').attachment_bucket).toBe('b-kept');
  }, 15000);
});

// Task #134: a way to start a second, unrelated ticket without leaving the dialog -
// the same end state as closing it and pressing the board's own New task button,
// just without the round trip.
describe('New task dialog - Start another', () => {
  afterEach(resetBetweenTests);

  it('is not offered on the Ask step', () => {
    installFetchMock();
    renderModal();

    expect(screen.queryByRole('button', { name: /Start another/ })).not.toBeInTheDocument();
  });

  it('is not offered for a subtask', () => {
    installFetchMock();
    renderModal({ parentId: 5, source: makeDraft() });

    expect(screen.queryByRole('button', { name: /Start another/ })).not.toBeInTheDocument();
  });

  it('clears a hand-typed ticket and returns to a blank Ask step, without touching the server', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal();

    await user.type(askBox(), 'expired sessions');
    await user.click(writeItMyselfButton());
    await user.type(titleBox(), 'login broken');

    await user.click(screen.getByRole('button', { name: /Start another/ }));

    expect(askBox()).toHaveValue('');
    expect(storedDraft('title')).toBeFalsy();
    expect(storedDraft('description')).toBeFalsy();
    expect(fetchMock.mock.calls.some(c => c[0].startsWith('/api/task-drafts/'))).toBe(false);
  });

  it('detaches a finished draft rather than deleting it, leaving it for the board', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const onDiscardSource = vi.fn();
    renderModal({ source: makeDraft({ attachment_bucket: 'b-kept' }), onDiscardSource });

    await user.click(screen.getByRole('button', { name: /Start another/ }));

    expect(onDiscardSource).toHaveBeenCalled();
    expect(called(fetchMock, '/api/task-drafts/3', 'DELETE')).toBe(false);
    // Nothing an earlier stop() might have restored lingers for the fresh dialog either.
    expect(storedDraft('title')).toBeFalsy();
    expect(storedDraft('bucket')).toBeFalsy();
  });

  it('detaches a still-running draft the same way Close does, leaving it writing', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const onDiscardSource = vi.fn();
    renderModal({ source: running(), onDiscardSource });

    await user.click(screen.getByRole('button', { name: /Start another/ }));

    expect(onDiscardSource).toHaveBeenCalled();
    expect(called(fetchMock, '/api/task-drafts/3', 'DELETE')).toBe(false);
  });

  // The board keys this dialog by its source, so detaching one (via onDiscardSource)
  // remounts it fresh rather than the dialog changing its own step in place. This
  // wraps it the same way Board.tsx does, to prove the whole round trip lands on a
  // blank Ask step without the dialog ever closing.
  it('returns to a blank Ask step and stays open, the way the board remounts it by key', async () => {
    const user = userEvent.setup();
    installFetchMock();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    function BoardLike() {
      const [source, setSource] = useState<AiDraft | null>(makeDraft());
      return (
        <QueryClientProvider client={qc}>
          <NewTaskModal
            key={source ? `draft-${source.id}` : 'new'}
            open
            onClose={() => {}}
            project={project}
            source={source}
            onDiscardSource={() => setSource(null)}
          />
        </QueryClientProvider>
      );
    }
    render(<BoardLike />);
    expect(titleBox()).toHaveValue('Improved title');

    await user.click(screen.getByRole('button', { name: /Start another/ }));

    expect(askBox()).toHaveValue('');
    expect(screen.queryByRole('button', { name: /Save for later/ })).not.toBeInTheDocument();
  });
});

// Task #140: words a caller already has - a finished investigation's recommended
// follow-up - opened as a ticket to read, edit and create, through the same form
// every other ticket goes through.
describe('New task dialog - opened on words a caller handed in', () => {
  afterEach(resetBetweenTests);

  const followUp: TaskDraft = {
    title: 'Batch the board refetch into one query',
    description: 'One query per card today.\n\nFollows up on #42: Why is the board slow to open?',
    priority: 'P1',
    workflow_id: null,
    repo_ids: [2],
    label_ids: [],
  };

  it('opens on the review with the words already filled in and the editor open', () => {
    installFetchMock();
    renderModal({ seed: followUp });

    expect(titleBox()).toHaveValue('Batch the board refetch into one query');
    expect(descriptionEditor()).toHaveValue(followUp.description);
    // Not the agent's words, so no "Friday drafted this" banner and no Redraft box.
    expect(screen.getByText(/Write the gist/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'What should be different' })).not.toBeInTheDocument();
  });

  it('still offers the normal Save for later / Start working choice', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ seed: followUp });

    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    const body = bodyOf(fetchMock, '/api/projects/7/tasks');
    expect(body.title).toBe('Batch the board refetch into one query');
    expect(body.description).toBe(followUp.description);
    expect(body.priority).toBe('P1');
    expect(body.repo_ids).toEqual([2]);
    // A follow-up is a task of its own, never a child of the ticket it came from.
    expect(body.parent_id).toBeNull();
    expect(body.start).toBeUndefined();
    expect(screen.getByRole('button', { name: /Start working/ })).toBeInTheDocument();
  });

  it('is editable before it is created: what is typed over the words is what is filed', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal({ seed: followUp });

    await user.clear(titleBox());
    await user.type(titleBox(), 'Batch the board refetch');
    await user.click(saveButton());

    await waitFor(() => expect(called(fetchMock, '/api/projects/7/tasks')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks').title).toBe('Batch the board refetch');
  });

  it('takes the project default workflow when the words name none', () => {
    installFetchMock();
    renderModal({ seed: followUp, project: { ...project, project: { ...project.project, default_workflow_id: 21 } } });

    expect(screen.getByRole('combobox', { name: 'Workflow' })).toHaveTextContent('Bugfix');
  });

  it('does not lose to a blank ticket somebody left in this project days ago', () => {
    installFetchMock();
    localStorage.setItem('friday.draft.task-new:7:root:title', 'something typed weeks ago');
    renderModal({ seed: followUp });

    expect(titleBox()).toHaveValue('Batch the board refetch into one query');
  });
});
