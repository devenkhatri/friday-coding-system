import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import WorkflowNew from './WorkflowNew';
import type { ProjectDetail, WorkflowDef, WorkflowDraft } from '../api';

// The new-workflow page: describe it and an agent drafts it, or start from a
// copy, or build from nothing. The draft is the server's; the page watches it.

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
  repos: [],
  labels: [],
  members: [],
  workflows: [],
  spend: 0,
};

const definition: WorkflowDef = {
  name: 'Docs change',
  description: 'For documentation-only changes.',
  stages: [
    {
      id: 'draft',
      title: 'Draft',
      model: 'sonnet',
      permissionMode: 'acceptEdits',
      allowedTools: ['Read', 'Edit'],
      gate: 'human',
      retry: 0,
      maxTurns: 40,
      timeoutMin: 20,
      prompt: 'Write the change.\nKeep it short.',
    },
    {
      id: 'sync',
      title: 'Sync with main',
      model: 'sonnet',
      permissionMode: 'acceptEdits',
      allowedTools: ['Read', 'Edit'],
      gate: 'auto',
      retry: 0,
      maxTurns: 40,
      timeoutMin: 20,
      prompt: 'Merge main in.',
      check: { command: 'npm test', rounds: 2, onExhausted: 'fail' },
    },
  ],
  finalize: { commit: true, pr: 'auto' },
  reflection: false,
};

function draft(status: WorkflowDraft['status'], over: Partial<WorkflowDraft> = {}): WorkflowDraft {
  return {
    id: 3,
    project_id: 7,
    status,
    input: { description: 'a docs workflow', hints: ['plan approval'], previous_yaml: null, notes: null },
    yaml: status === 'ready' ? 'name: Docs change\n' : null,
    definition: status === 'ready' ? definition : null,
    error: status === 'error' ? 'the draft did not validate: stage "draft": prompt is required' : null,
    cost_usd: 0.2,
    created_at: '',
    updated_at: '',
    last_event: null,
    ...over,
  };
}

function EditorProbe() {
  const loc = useLocation();
  return <div data-testid="editor">{JSON.stringify(loc.state ?? null)}</div>;
}

function renderPage(fetchImpl: (url: string, init: any) => Promise<Response>, entry = '/projects/7/workflows/new') {
  vi.stubGlobal('fetch', vi.fn(fetchImpl));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/projects/:projectId" element={<Outlet context={project} />}>
            <Route path="workflows/new" element={<WorkflowNew />} />
            <Route path="workflows/new/edit" element={<EditorProbe />} />
            <Route path="workflows" element={<div>list</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return qc;
}

const json = (d: unknown, status = 200) => ({ ok: status < 400, status, json: async () => d }) as Response;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('WorkflowNew', () => {
  it('describes, drafts, shows the draft, and saves it as a workflow', async () => {
    const user = userEvent.setup();
    const calls: { url: string; init: any }[] = [];
    let state: WorkflowDraft['status'] = 'running';
    const qc = renderPage(async (url, init = {}) => {
      calls.push({ url, init });
      if (url === '/api/projects/7/workflows' && (init.method ?? 'GET') === 'GET') return json({ workflows: [] });
      if (url === '/api/projects/7/workflows/generate') return json(draft('running'), 202);
      if (url === '/api/workflow-drafts/3') {
        const d = draft(state);
        state = 'ready';
        return json(d);
      }
      if (url === '/api/projects/7/workflows' && init.method === 'POST') return json({ id: 9, name: 'Docs change' });
      if (url === '/api/workflow-drafts/3' && init.method === 'DELETE') return json({ ok: true });
      throw new Error(`unhandled ${init.method ?? 'GET'} ${url}`);
    });

    await user.type(screen.getByRole('textbox', { name: 'Describe the workflow' }), 'a docs workflow');
    await user.click(screen.getByRole('button', { name: 'plan approval' }));
    await user.click(screen.getByRole('button', { name: /Draft the workflow/ }));

    const gen = calls.find(c => c.url === '/api/projects/7/workflows/generate')!;
    expect(JSON.parse(gen.init.body)).toEqual({ description: 'a docs workflow', hints: ['plan approval'] });

    // The page polls the draft on a real 2s interval while it runs. Waiting for
    // that timer to fire raced the test runner under load (a busy machine can
    // stall a real setTimeout well past a few seconds), so once the first poll
    // has landed as "running", force the next poll instead of waiting on the
    // clock. The draft comes back ready on that poll: name, shape, and stages.
    await waitFor(() => expect(qc.getQueryData<WorkflowDraft>(['workflow-draft', 3])?.status).toBe('running'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: ['workflow-draft', 3] });
    });
    expect(await screen.findByText('Docs change')).toBeInTheDocument();
    expect(screen.getByText('draft ready')).toBeInTheDocument();
    expect(screen.getAllByText(/Sync with main/).length).toBeGreaterThan(0);
    expect(screen.getByText('Write the change.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save workflow' }));
    await waitFor(() => expect(screen.getByText('list')).toBeInTheDocument());
    const saved = calls.find(c => c.url === '/api/projects/7/workflows' && c.init?.method === 'POST')!;
    expect(JSON.parse(saved.init.body)).toEqual({ definition });
    expect(calls.some(c => c.url === '/api/workflow-drafts/3' && c.init?.method === 'DELETE')).toBe(true);
  });

  it('regenerates with notes against the previous draft, and opens a draft in the editor', async () => {
    const user = userEvent.setup();
    const calls: { url: string; init: any }[] = [];
    renderPage(async (url, init = {}) => {
      calls.push({ url, init });
      if (url === '/api/projects/7/workflows' && (init.method ?? 'GET') === 'GET') return json({ workflows: [] });
      if (url === '/api/workflow-drafts/3') return json(draft('ready'));
      if (url === '/api/projects/7/workflows/generate') return json(draft('running', { id: 4 }), 202);
      if (url === '/api/workflow-drafts/4') return json(draft('ready', { id: 4 }));
      if (init.method === 'DELETE') return json({ ok: true });
      throw new Error(`unhandled ${init.method ?? 'GET'} ${url}`);
    }, '/projects/7/workflows/new?draft=3');

    await screen.findByText('draft ready');
    await user.click(screen.getByRole('button', { name: /Regenerate with notes/ }));
    await user.type(screen.getByRole('textbox', { name: 'What should change' }), 'drop the human gate');
    await user.click(screen.getByRole('button', { name: 'Regenerate' }));
    const gen = calls.find(c => c.url === '/api/projects/7/workflows/generate')!;
    expect(JSON.parse(gen.init.body)).toEqual({
      description: 'a docs workflow',
      hints: ['plan approval'],
      previous_yaml: 'name: Docs change\n',
      notes: 'drop the human gate',
    });

    await screen.findByText('draft ready');
    await user.click(screen.getByRole('button', { name: /Open in editor/ }));
    await waitFor(() => expect(screen.getByTestId('editor')).toHaveTextContent('"name":"Docs change"'));
  });

  it('shows why a draft failed and offers to try again', async () => {
    renderPage(async (url, init = {}) => {
      if (url === '/api/projects/7/workflows' && (init.method ?? 'GET') === 'GET') return json({ workflows: [] });
      if (url === '/api/workflow-drafts/3') return json(draft('error'));
      throw new Error(`unhandled ${init.method ?? 'GET'} ${url}`);
    }, '/projects/7/workflows/new?draft=3');
    expect(await screen.findByText(/prompt is required/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Try again/ })).toBeInTheDocument();
  });

  it('opens a copy of an existing workflow in the editor', async () => {
    const user = userEvent.setup();
    renderPage(async (url, init = {}) => {
      if (url === '/api/projects/7/workflows' && (init.method ?? 'GET') === 'GET') {
        return json({
          workflows: [
            { id: 5, project_id: 7, name: 'Feature', description: 'd', source: 'builtin', updated_at: '', definition },
          ],
        });
      }
      throw new Error(`unhandled ${init.method ?? 'GET'} ${url}`);
    });
    await user.click(await screen.findByRole('button', { name: /^Feature/ }));
    await waitFor(() => expect(screen.getByTestId('editor')).toHaveTextContent('"name":"Docs change copy"'));
  });
});
