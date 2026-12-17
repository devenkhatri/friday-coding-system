import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Workflows from './Workflows';
import type { ProjectDetail, StageDef, Workflow } from '../api';

// The workflow list's chip strip (PipelineChips): a stage that names a rung
// shows the rung, never the placeholder model the schema fills in for
// compatibility (docs/workflow-simplification-plan.md, Phase 3).

const project: ProjectDetail = {
  project: {
    id: 1,
    name: 'Demo',
    role: 'admin',
    auto_run: false,
    max_concurrent: 2,
    max_run_cost: 0,
    auto_approve_plans: false,
    path: '/tmp/demo',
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

const stage = (id: string, title: string, over: Partial<StageDef> = {}): StageDef => ({
  id,
  title,
  model: 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: ['Read'],
  gate: 'auto',
  retry: 0,
  maxTurns: 40,
  timeoutMin: 20,
  prompt: `do ${id}`,
  ...over,
});

const workflow: Workflow = {
  id: 5,
  project_id: 1,
  name: 'Feature',
  description: 'the default workflow',
  source: 'builtin',
  updated_at: new Date().toISOString(),
  tasks: 0,
  definition: {
    name: 'Feature',
    description: 'the default workflow',
    stages: [
      stage('plan', 'Plan', { rung: 'think', gate: 'human' }),
      stage('implement', 'Implement', {
        rung: 'build',
        check: {
          rounds: 5,
          onExhausted: 'fail',
          command: 'npm test',
          judge: { model: 'sonnet', prompt: 'verify', allowedTools: ['Read'], maxTurns: 20, timeoutMin: 10 },
        },
      }),
      stage('verify', 'Verify in browser', { rung: 'build', app: true }),
    ],
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
  },
};

const json = (d: unknown) => ({ ok: true, status: 200, json: async () => d }) as Response;

function renderPage() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/projects/1/workflows') return json({ workflows: [workflow] });
      throw new Error(`unhandled GET ${url}`);
    }),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/projects/1/workflows']}>
        <Routes>
          <Route path="/projects/:projectId" element={<Outlet context={project} />}>
            <Route path="workflows" element={<Workflows />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Workflows list, a stage that names a rung', () => {
  it('shows the rung on the chip and never the placeholder model', async () => {
    renderPage();
    await screen.findByText('Feature');
    expect(screen.getByText('think')).toBeInTheDocument();
    // Two stages run on the build rung; the chip strip carries it twice.
    expect(screen.getAllByText('build')).toHaveLength(2);
    expect(screen.queryByText('sonnet')).not.toBeInTheDocument();
  });

  it('drops "by <model>" for a judge that follows the stage, since it names none of its own', async () => {
    renderPage();
    await screen.findByText('Feature');
    // Implement's judge names no model, so its judge.model equals the stage's
    // own placeholder model (both "sonnet") - the chip reads "judged", not
    // "judged by sonnet".
    expect(screen.getByText(/judged/)).toHaveTextContent(/^5 · judged · cmd$/);
  });
});
