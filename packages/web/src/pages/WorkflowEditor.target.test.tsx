import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import WorkflowEditor from './WorkflowEditor';
import { api, type StageDef, type WorkflowDef } from '../api';

// The workflow's target in the editor (docs/video-plan.md, Sub-project 2): a
// builtin states it as a read-only line, a custom workflow chooses it, and
// only 'video' is ever written into the definition.

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api');
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() } };
});

const stage: StageDef = {
  id: 'plan',
  title: 'Storyboard',
  model: 'sonnet',
  permissionMode: 'default',
  allowedTools: ['Read', 'Glob', 'Grep', 'Bash'],
  gate: 'human',
  retry: 0,
  maxTurns: 40,
  timeoutMin: 25,
  prompt: 'write the storyboard',
};

const definition = (over: Partial<WorkflowDef> = {}): WorkflowDef => ({
  name: 'Video',
  description: 'storyboard, then the cut',
  stages: [stage],
  finalize: { commit: true, pr: 'skip' },
  reflection: false,
  ...over,
});

const project: any = {
  project: {
    id: 1,
    name: 'Demo',
    role: 'admin',
    model_ladder: {
      think: { model: 'opus', effort: 'high' },
      build: { model: 'sonnet', effort: 'medium' },
      mechanical: { model: 'sonnet', effort: '' },
    },
  },
};

function renderEditor() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/projects/1/workflows/7']}>
        <Routes>
          <Route path="/projects/:projectId/workflows" element={<Outlet context={project} />}>
            <Route path=":workflowId" element={<WorkflowEditor />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function serve(source: string, def: WorkflowDef) {
  vi.mocked(api.get).mockImplementation((path: string) =>
    path.endsWith('/workflows')
      ? Promise.resolve({ options: { models: [], tools: [], permissionModes: [] } } as any)
      : path.endsWith('/stage-templates')
        ? Promise.resolve({ templates: [] } as any)
        : Promise.resolve({ source, definition: def, yaml: 'name: Video\n' } as any),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.post).mockImplementation(async (_path: string, body: any) => ({
    ok: true,
    definition: body.definition,
    yaml: 'name: Video\n',
  }));
  vi.mocked(api.put).mockResolvedValue({ id: 7 });
});

describe('WorkflowEditor target', () => {
  it('shows a builtin video workflow as a read-only line', async () => {
    serve('builtin', definition({ target: 'video' }));
    renderEditor();
    const line = await screen.findByLabelText('Works on');
    expect(line.tagName).not.toBe('SELECT');
    expect(within(line).getByText("A video, in the project's video workspace")).toBeInTheDocument();
  });

  it('lets a custom workflow choose video, and saves only that', async () => {
    const user = userEvent.setup();
    serve('custom', definition());
    renderEditor();
    const select = await screen.findByRole('combobox', { name: 'Works on' });
    expect(select).toHaveTextContent('Code in the project repositories');

    await user.click(select);
    await user.click(screen.getByRole('option', { name: "A video, in the project's video workspace" }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Save workflow/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /Save workflow/ }));

    await waitFor(() => expect(api.put).toHaveBeenCalled());
    const [, body] = vi.mocked(api.put).mock.calls[0] as [string, { definition: WorkflowDef }];
    expect(body.definition.target).toBe('video');
  });
});
