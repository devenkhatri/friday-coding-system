import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, within, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Routes, Route, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast as sonnerToast } from 'sonner';
import Docs from './Docs';
import type { Doc, DocUmbrella, ProjectDetail, ProposedTask } from '../api';

// An in-memory stand-in for the docs routes, so the page's fetches and the
// react-query refetch after each mutation exercise real state rather than a
// canned response. Uploads arrive as the raw body with the name in a header,
// exactly as the server expects them.

// The BreakdownModal dialog toasts through sonner directly (ui.tsx's useToast),
// so asserting what a press told the person needs the module mocked - see
// PlanMode.test.tsx and NewTaskModal.test.tsx.
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  Toaster: () => null,
}));

interface State {
  docs: Doc[];
  content: Record<number, string>;
  nextId: number;
  breakdownTasks: ProposedTask[];
}

const at = '2026-09-01T00:00:00.000Z';

// Every doc the server hands back carries the plan fields even when it is a
// plain reference (docs/workflow-simplification-plan.md, Phase 4): a reference
// always reads as not_broken_down with no umbrella and no session.
function refDoc(overrides: Partial<Doc>): Doc {
  return {
    id: 1,
    project_id: 7,
    slug: 'coding-standards',
    title: 'Coding standards',
    description: 'House style',
    created_by: 1,
    created_at: at,
    updated_at: at,
    attachment_id: 11,
    filename: 'coding-standards.md',
    media_type: 'text/markdown',
    bytes: 30,
    editable: true,
    kind: 'reference',
    part: null,
    umbrella_task_id: null,
    plan_state: 'not_broken_down',
    umbrella: null,
    breaking_session_id: null,
    ...overrides,
  };
}

const umbrella: DocUmbrella = {
  id: 55,
  task_number: 12,
  title: 'Ship the onboarding flow',
  status: 'in_progress',
  children_total: 5,
  children_done: 2,
};

function planDoc(overrides: Partial<Doc>): Doc {
  return refDoc({
    id: 3,
    slug: 'onboarding-plan',
    title: 'Onboarding plan',
    description: 'Three-phase rollout',
    filename: 'onboarding-plan.md',
    kind: 'plan',
    ...overrides,
  });
}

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
    prefix: 'FRI',
    default_repo_id: null,
    github_account: null,
  },
  repos: [],
  labels: [],
  members: [],
  workflows: [],
  spend: 0,
};

function makeState(): State {
  return {
    docs: [
      refDoc({}),
      refDoc({
        id: 2,
        slug: 'brand-kit',
        title: 'Brand kit',
        description: 'Logos and colours',
        attachment_id: 12,
        filename: 'kit.png',
        media_type: 'image/png',
        bytes: 2048,
        editable: false,
      }),
    ],
    content: { 1: '# Standards\n- tests first' },
    nextId: 3,
    breakdownTasks: [
      {
        title: 'Build the welcome screen',
        description: 'First-run onboarding.',
        priority: 'P1',
        repo_id: 1,
        workflow_id: null,
        touches: [],
        depends_on: [],
        overlap_depends_on: [],
        effort_level: 'standard',
        effort_reason: '',
      },
    ],
  };
}

const slugOf = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

function installFetchMock(state: State) {
  const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
    const method = opts.method ?? 'GET';
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : null;
    const header = (name: string) => opts.headers?.[name] ?? opts.headers?.[name.toLowerCase()];

    if (url === '/api/projects/7/docs' && method === 'GET') return json({ docs: state.docs });

    if (url === '/api/projects/7/docs' && method === 'POST') {
      const title = String(body.title ?? '').trim();
      if (!title) return json({ error: 'a title is required' }, 400);
      const doc = refDoc({
        id: state.nextId++,
        slug: slugOf(title),
        title,
        description: String(body.description ?? ''),
        attachment_id: 100 + state.nextId,
        filename: `${slugOf(title)}.md`,
        kind: body.kind === 'plan' ? 'plan' : 'reference',
      });
      state.docs = [doc, ...state.docs];
      state.content[doc.id] = body.content || `# ${title}\n`;
      return json(doc);
    }

    if (url.startsWith('/api/projects/7/docs/upload') && method === 'POST') {
      const params = new URL(url, 'http://x').searchParams;
      const filename = String(header('x-filename'));
      const mediaType = String(header('Content-Type'));
      const title = params.get('title') ?? filename.replace(/\.[A-Za-z0-9]{1,8}$/, '');
      const doc = refDoc({
        id: state.nextId++,
        slug: slugOf(title),
        title,
        description: params.get('description') ?? '',
        attachment_id: 100 + state.nextId,
        filename,
        media_type: mediaType,
        bytes: (opts.body as File).size,
        editable: mediaType.startsWith('text/'),
        kind: params.get('kind') === 'plan' ? 'plan' : 'reference',
      });
      state.docs = [doc, ...state.docs];
      return json(doc);
    }

    const breakdownMatch = url.match(/^\/api\/projects\/7\/docs\/(\d+)\/breakdown$/);
    if (breakdownMatch && method === 'POST') {
      return json({ tasks: state.breakdownTasks, cost_usd: 0.03, session_id: 42 });
    }

    if (url === '/api/projects/7/tasks/batch' && method === 'POST') {
      return json({ umbrella_id: 55, created: body.tasks.map((t: any, i: number) => ({ id: 200 + i, ...t })) });
    }

    const fileMatch = url.match(/^\/api\/docs\/(\d+)\/file$/);
    if (fileMatch && method === 'PUT') {
      const id = Number(fileMatch[1]);
      const filename = String(header('x-filename'));
      const mediaType = String(header('Content-Type'));
      state.docs = state.docs.map(d =>
        d.id === id
          ? {
              ...d,
              filename,
              media_type: mediaType,
              attachment_id: 200 + id,
              editable: mediaType.startsWith('text/'),
              updated_at: '2026-09-02T00:00:00.000Z',
            }
          : d,
      );
      return json(state.docs.find(d => d.id === id));
    }

    const docMatch = url.match(/^\/api\/docs\/(\d+)$/);
    if (docMatch) {
      const id = Number(docMatch[1]);
      const doc = state.docs.find(d => d.id === id);
      if (!doc) return json({ error: 'document not found' }, 404);
      if (method === 'GET') return json(doc.editable ? { ...doc, content: state.content[id] ?? '' } : doc);
      if (method === 'PUT') {
        if (body.slug !== undefined && !/^[a-z0-9][a-z0-9-]{0,59}$/.test(body.slug))
          return json({ error: 'a slug is lowercase letters, digits and dashes, up to 60 characters' }, 400);
        const next = { ...doc, updated_at: '2026-09-02T00:00:00.000Z' };
        if (body.title !== undefined) next.title = body.title;
        if (body.description !== undefined) next.description = body.description;
        if (body.slug !== undefined) next.slug = body.slug;
        if (body.content !== undefined) state.content[id] = body.content;
        state.docs = state.docs.map(d => (d.id === id ? next : d));
        return json(next);
      }
      if (method === 'DELETE') {
        state.docs = state.docs.filter(d => d.id !== id);
        return json({ ok: true });
      }
    }

    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function Location() {
  const loc = useLocation();
  return <div data-testid="location">{loc.pathname}</div>;
}

// Docs is nested under ProjectShell in the real app, which fetches the project
// once and hands it down as outlet context; this stands in for that so the
// plan breakdown dialog (which needs the project's repos and workflows) has
// what it needs without a second fetch of its own.
function ProjectOutlet() {
  return <Outlet context={project} />;
}

function renderDocs(path = '/projects/7/docs') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<ProjectOutlet />}>
            <Route
              path="/projects/:projectId/docs"
              element={
                <>
                  <Docs />
                  <Location />
                </>
              }
            />
            <Route
              path="/projects/:projectId/docs/:slug"
              element={
                <>
                  <Docs />
                  <Location />
                </>
              }
            />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Docs page', () => {
  beforeEach(() => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('lists the documents and opens the one named in the URL with its content and reference', async () => {
    installFetchMock(makeState());
    renderDocs('/projects/7/docs/coding-standards');

    expect(await screen.findByRole('button', { name: /^Coding standards/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Brand kit/ })).toBeInTheDocument();
    expect(await screen.findByDisplayValue(/tests first/)).toBeInTheDocument();
    expect(screen.getByText('@doc:coding-standards')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Coding standards/ })).toHaveAttribute('aria-current', 'true');
  });

  it('opens a document from the list, putting its slug in the URL, and previews an image', async () => {
    const user = userEvent.setup();
    installFetchMock(makeState());
    renderDocs();

    expect(await screen.findByText('Pick a document')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Brand kit/ }));
    expect(screen.getByTestId('location')).toHaveTextContent('/projects/7/docs/brand-kit');
    const img = await screen.findByRole('img', { name: 'Brand kit' });
    expect(img).toHaveAttribute('src', '/api/attachments/12');
    expect(screen.queryByLabelText('Document content')).toBeNull();
  });

  it('creates a note from the modal and opens it', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock(makeState());
    renderDocs();

    await screen.findByRole('button', { name: /^Coding standards/ });
    await user.click(screen.getByRole('button', { name: /New note/ }));
    await user.type(screen.getByLabelText('Title'), 'Release checklist');
    await user.type(screen.getByLabelText('What is it for?'), 'Steps before every release');
    await user.click(screen.getByRole('button', { name: 'Create' }));

    const post = fetchMock.mock.calls.find(c => c[0] === '/api/projects/7/docs' && c[1]?.method === 'POST');
    expect(post).toBeTruthy();
    expect(JSON.parse(post![1].body)).toMatchObject({
      title: 'Release checklist',
      description: 'Steps before every release',
      kind: 'reference',
    });
    expect(await screen.findByRole('button', { name: /^Release checklist/ })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/projects/7/docs/release-checklist');
    expect(await screen.findByDisplayValue(/# Release checklist/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Title')).toBeNull();
  });

  it('uploads a file as the raw body with its name in a header, titled after the file', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock(makeState());
    renderDocs();

    await screen.findByRole('button', { name: /^Coding standards/ });
    const file = new File(['%PDF-1.4'], 'API design.pdf', { type: 'application/pdf' });
    await user.upload(screen.getByTestId('doc-upload'), file);

    const post = fetchMock.mock.calls.find(c => String(c[0]).startsWith('/api/projects/7/docs/upload'));
    expect(post).toBeTruthy();
    expect(post![1].method).toBe('POST');
    expect(post![1].headers['x-filename']).toBe('API design.pdf');
    expect(post![1].headers['Content-Type']).toBe('application/pdf');
    expect(post![1].body).toBe(file);

    expect(await screen.findByRole('button', { name: /^API design/ })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/projects/7/docs/api-design');
    expect(await screen.findByTitle('API design')).toHaveAttribute(
      'src',
      expect.stringMatching(/^\/api\/attachments\//),
    );
  });

  it('uploads every file from a multi-file picker selection', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock(makeState());
    renderDocs();

    await screen.findByRole('button', { name: /^Coding standards/ });
    const first = new File(['one'], 'one.md', { type: 'text/markdown' });
    const second = new File(['two'], 'two.md', { type: 'text/markdown' });
    await user.upload(screen.getByTestId('doc-upload'), [first, second]);

    const uploads = fetchMock.mock.calls.filter(c => String(c[0]).startsWith('/api/projects/7/docs/upload'));
    expect(uploads).toHaveLength(2);
    expect(uploads.map(c => c[1].headers['x-filename']).sort()).toEqual(['one.md', 'two.md']);
    expect(await screen.findByRole('button', { name: /^one/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^two/ })).toBeInTheDocument();
  });

  it('uploads every file dropped onto the list at once', async () => {
    const fetchMock = installFetchMock(makeState());
    renderDocs();

    await screen.findByRole('button', { name: /^Coding standards/ });
    const first = new File(['one'], 'dropped-one.md', { type: 'text/markdown' });
    const second = new File(['two'], 'dropped-two.md', { type: 'text/markdown' });
    const dropTarget = screen.getByRole('button', { name: /^Coding standards/ }).closest('.rounded-xl')!;
    fireEvent.drop(dropTarget, { dataTransfer: { files: [first, second] } });

    const uploadsOf = () => fetchMock.mock.calls.filter(c => String(c[0]).startsWith('/api/projects/7/docs/upload'));
    await waitFor(() => expect(uploadsOf()).toHaveLength(2));
    expect(
      uploadsOf()
        .map(c => c[1].headers['x-filename'])
        .sort(),
    ).toEqual(['dropped-one.md', 'dropped-two.md']);
    expect(await screen.findByRole('button', { name: /^dropped-one/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^dropped-two/ })).toBeInTheDocument();
  });

  it('reports one failed upload in the middle of a batch without blocking the files around it', async () => {
    const user = userEvent.setup();
    const state = makeState();
    const fetchMock = installFetchMock(state);
    const raw = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, opts: any = {}) => {
      if (String(url).startsWith('/api/projects/7/docs/upload') && opts.headers?.['x-filename'] === 'bad.md')
        return { ok: false, status: 400, json: async () => ({ error: 'rejected' }) } as Response;
      return raw(url, opts);
    });
    renderDocs();

    await screen.findByRole('button', { name: /^Coding standards/ });
    const before = new File(['ok'], 'before.md', { type: 'text/markdown' });
    const bad = new File(['no'], 'bad.md', { type: 'text/markdown' });
    const after = new File(['ok'], 'after.md', { type: 'text/markdown' });
    await user.upload(screen.getByTestId('doc-upload'), [before, bad, after]);

    // Both the file before and the file after the failure have to land - a
    // regression that wraps the whole loop in one try/catch and stops on the
    // first rejection would still upload "before" and still toast "rejected",
    // but would never reach "after".
    expect(await screen.findByRole('button', { name: /^before/ })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /^after/ })).toBeInTheDocument();
    expect(sonnerToast.error).toHaveBeenCalledWith('rejected', expect.anything());
  });

  it('edits a note and saves the new content with a PUT', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock(makeState());
    renderDocs('/projects/7/docs/coding-standards');

    const textarea = await screen.findByDisplayValue(/tests first/);
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    await user.type(textarea, '\n- no any');
    expect(save).toBeEnabled();
    await user.click(save);

    const put = fetchMock.mock.calls.find(c => c[0] === '/api/docs/1' && c[1]?.method === 'PUT');
    expect(put).toBeTruthy();
    expect(JSON.parse(put![1].body).content).toContain('- no any');
    expect(await screen.findByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('copies the reference to the clipboard', async () => {
    const user = userEvent.setup();
    installFetchMock(makeState());
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderDocs('/projects/7/docs/coding-standards');

    await screen.findByDisplayValue(/tests first/);
    await user.click(screen.getByRole('button', { name: 'Copy the reference' }));
    expect(writeText).toHaveBeenCalledWith('@doc:coding-standards');
  });

  it('renames the reference through the modal and follows the new slug', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock(makeState());
    renderDocs('/projects/7/docs/coding-standards');

    await screen.findByDisplayValue(/tests first/);
    await user.click(screen.getByRole('button', { name: 'Rename the reference' }));
    const input = screen.getByLabelText('Reference name');
    await user.clear(input);
    await user.type(input, 'house-style{Enter}');

    const put = fetchMock.mock.calls.find(c => c[0] === '/api/docs/1' && c[1]?.method === 'PUT');
    expect(JSON.parse(put![1].body)).toEqual({ slug: 'house-style' });
    expect(await screen.findByText('@doc:house-style')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/projects/7/docs/house-style');
  });

  it('deletes a document after confirming and returns to the list', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock(makeState());
    renderDocs('/projects/7/docs/coding-standards');

    await screen.findByDisplayValue(/tests first/);
    await user.click(screen.getByRole('button', { name: 'Delete Coding standards' }));

    expect(window.confirm).toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(c => c[0] === '/api/docs/1' && c[1]?.method === 'DELETE')).toBe(true);
    expect(await screen.findByText('Pick a document')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Coding standards/ })).toBeNull();
    expect(screen.getByTestId('location')).toHaveTextContent('/projects/7/docs');
  });

  it('filters the list by title, slug or description', async () => {
    const user = userEvent.setup();
    installFetchMock(makeState());
    renderDocs();

    await screen.findByRole('button', { name: /^Coding standards/ });
    await user.type(screen.getByLabelText('Search documents'), 'logos');
    expect(screen.queryByRole('button', { name: /^Coding standards/ })).toBeNull();
    expect(screen.getByRole('button', { name: /^Brand kit/ })).toBeInTheDocument();
  });

  it('says so when the URL names a document that does not exist', async () => {
    installFetchMock(makeState());
    renderDocs('/projects/7/docs/nope');
    expect(await screen.findByText('No document called @doc:nope')).toBeInTheDocument();
  });

  it('shows an empty state and the how-to when the project has no documents', async () => {
    installFetchMock({ docs: [], content: {}, nextId: 1, breakdownTasks: [] });
    renderDocs();
    expect(await screen.findByText('No documents yet')).toBeInTheDocument();
    expect(screen.getByText(/Drop a file, or write a note/)).toBeInTheDocument();
  });
});

describe('Docs page - Plans', () => {
  beforeEach(() => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.mocked(sonnerToast).mockClear();
  });

  it('splits the list into Reference and Plans sections', async () => {
    const state = makeState();
    state.docs = [refDoc({}), planDoc({ id: 3 })];
    installFetchMock(state);
    renderDocs();

    const referenceHeading = await screen.findByText('Reference', { selector: 'div' });
    expect(referenceHeading).toBeInTheDocument();
    expect(screen.getByText('Plans', { selector: 'div' })).toBeInTheDocument();
    const referenceSection = referenceHeading.parentElement!;
    expect(within(referenceSection).getByRole('button', { name: /^Coding standards/ })).toBeInTheDocument();
  });

  it('offers a kind picker on the new-note form, defaulting to reference', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock(makeState());
    renderDocs();

    await screen.findByRole('button', { name: /^Coding standards/ });
    await user.click(screen.getByRole('button', { name: /New note/ }));
    expect(screen.getByRole('button', { name: 'Reference' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'Plan' }));
    await user.type(screen.getByLabelText('Title'), 'Rollout plan');
    await user.click(screen.getByRole('button', { name: 'Create' }));

    const post = fetchMock.mock.calls.find(c => c[0] === '/api/projects/7/docs' && c[1]?.method === 'POST');
    expect(JSON.parse(post![1].body)).toMatchObject({ kind: 'plan' });
  });

  it('shows the not-broken-down badge and its button', async () => {
    const state = makeState();
    state.docs = [planDoc({ plan_state: 'not_broken_down' })];
    installFetchMock(state);
    renderDocs();

    expect(await screen.findByText('Not broken down')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Break down into tasks/ })).toBeInTheDocument();
  });

  it('shows the breaking-down badge with a progress indicator', async () => {
    const state = makeState();
    state.docs = [planDoc({ plan_state: 'breaking_down', breaking_session_id: 9 })];
    installFetchMock(state);
    renderDocs();

    expect(await screen.findByText('Breaking down')).toBeInTheDocument();
  });

  it('shows the converted badge, the umbrella link and the child count', async () => {
    const state = makeState();
    state.docs = [planDoc({ plan_state: 'converted', umbrella_task_id: umbrella.id, umbrella })];
    installFetchMock(state);
    renderDocs();

    expect(await screen.findByText('Converted to tasks')).toBeInTheDocument();
    expect(screen.getByText('5 tasks, 2 done')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Ship the onboarding flow/ })).toBeInTheDocument();
  });

  it('shows the done badge', async () => {
    const state = makeState();
    state.docs = [
      planDoc({
        plan_state: 'done',
        umbrella_task_id: umbrella.id,
        umbrella: { ...umbrella, status: 'done', children_done: 5 },
      }),
    ];
    installFetchMock(state);
    renderDocs();

    expect(await screen.findByText('Done')).toBeInTheDocument();
  });

  it('shows the changed-since-breakdown badge and its button', async () => {
    const state = makeState();
    state.docs = [planDoc({ plan_state: 'changed', umbrella_task_id: umbrella.id, umbrella })];
    installFetchMock(state);
    renderDocs();

    expect(await screen.findByText('Changed since breakdown')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Break down the changes/ })).toBeInTheDocument();
  });

  it('calls the breakdown route and opens the review dialog', async () => {
    const user = userEvent.setup();
    const state = makeState();
    state.docs = [planDoc({ plan_state: 'not_broken_down' })];
    const fetchMock = installFetchMock(state);
    renderDocs();

    await user.click(await screen.findByRole('button', { name: /Break down into tasks/ }));

    expect(fetchMock.mock.calls.some(c => c[0] === '/api/projects/7/docs/3/breakdown' && c[1]?.method === 'POST')).toBe(
      true,
    );
    expect(await screen.findByRole('dialog', { name: 'Break down into tasks' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Umbrella title' })).toHaveValue('Onboarding plan');
    expect(screen.getByDisplayValue('Build the welcome screen')).toBeInTheDocument();
  });

  it('sends doc_id and start when Create and start is pressed', async () => {
    const user = userEvent.setup();
    const state = makeState();
    state.docs = [planDoc({ plan_state: 'not_broken_down' })];
    const fetchMock = installFetchMock(state);
    renderDocs();

    await user.click(await screen.findByRole('button', { name: /Break down into tasks/ }));
    await screen.findByRole('dialog', { name: 'Break down into tasks' });
    await user.click(screen.getByRole('button', { name: /Create and start/ }));

    const batch = fetchMock.mock.calls.find(c => c[0] === '/api/projects/7/tasks/batch' && c[1]?.method === 'POST');
    expect(batch).toBeTruthy();
    expect(JSON.parse(batch![1].body)).toMatchObject({ doc_id: 3, start: true });
  });

  it('the plain Create button sends doc_id without start', async () => {
    const user = userEvent.setup();
    const state = makeState();
    state.docs = [planDoc({ plan_state: 'not_broken_down' })];
    const fetchMock = installFetchMock(state);
    renderDocs();

    await user.click(await screen.findByRole('button', { name: /Break down into tasks/ }));
    await screen.findByRole('dialog', { name: 'Break down into tasks' });
    await user.click(screen.getByRole('button', { name: /^Create \d+ tasks?$/ }));

    const batch = fetchMock.mock.calls.find(c => c[0] === '/api/projects/7/tasks/batch' && c[1]?.method === 'POST');
    expect(batch).toBeTruthy();
    const parsed = JSON.parse(batch![1].body);
    expect(parsed.doc_id).toBe(3);
    expect(parsed.start).toBeUndefined();
  });
});
