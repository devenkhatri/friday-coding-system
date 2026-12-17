import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectImportPreview, ProjectImportResult } from '../../api';
import { ToastProvider } from '../../ui';
import { ImportProjectButton } from './ImportProjectButton';
import { ExportProjectButton } from './ExportProjectButton';

// A project import lands the whole upload's summary in one response - there is no
// separate preview call the way a task import has one - and a name conflict has to
// leave the operator exactly where they were, not drop them back to a blank form.

function SettingsProbe() {
  const { projectId } = useParams();
  return <div data-testid="settings-probe">Settings for project {projectId}</div>;
}

function renderButton() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/import']}>
          <Routes>
            <Route path="/import" element={<ImportProjectButton />} />
            <Route path="/projects/:projectId/settings" element={<SettingsProbe />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

function basePreview(over: Partial<ProjectImportPreview> = {}): ProjectImportPreview {
  return {
    name: 'Imported Co',
    repos: ['backend', 'frontend'],
    workflows: ['Feature'],
    labels: 3,
    tasks: 12,
    memory_files: 4,
    docs: 2,
    name_taken: false,
    ...over,
  };
}

function installFetchMock(opts: {
  preview: ProjectImportPreview;
  confirmStatus?: number;
  confirmError?: string;
  confirmResult?: ProjectImportResult;
}) {
  const fetchMock = vi.fn(async (url: string, init: any = {}) => {
    const method = init.method ?? 'GET';
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (url === '/api/imports' && method === 'POST')
      return json({ token: 'tok-2', kind: 'project', summary: opts.preview });
    if (url === '/api/projects/import' && method === 'POST') {
      if (opts.confirmStatus) return json({ error: opts.confirmError }, opts.confirmStatus);
      return json(opts.confirmResult ?? { project_id: 1, notes: [] });
    }
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const resetBetweenTests = () => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
};

const upload = async (user: ReturnType<typeof userEvent.setup>, name = 'project.friday-project.json') => {
  const file = new File(['{}'], name, { type: 'application/json' });
  await user.upload(screen.getByLabelText('Import project file'), file);
};

describe('ImportProjectButton', () => {
  afterEach(resetBetweenTests);

  it('previews the counts, repos and workflows from the uploaded bundle', async () => {
    const user = userEvent.setup();
    installFetchMock({ preview: basePreview() });
    renderButton();

    await upload(user);

    expect(await screen.findByDisplayValue('Imported Co')).toBeInTheDocument();
    const counts = screen.getByText(/12 tasks/);
    expect(counts).toHaveTextContent('12 tasks, 3 labels, 4 memory files, 2 documents');
    expect(screen.getByText('Workflows: Feature')).toBeInTheDocument();
    expect(screen.getByText('Repos: backend, frontend')).toBeInTheDocument();
  });

  it("pre-fills a different name and explains why when the bundle's own name is already taken", async () => {
    const user = userEvent.setup();
    installFetchMock({ preview: basePreview({ name_taken: true }) });
    renderButton();

    await upload(user);

    expect(await screen.findByDisplayValue('Imported Co (imported)')).toBeInTheDocument();
    expect(
      screen.getByText('A project called "Imported Co" already exists here, so the import needs a different name.'),
    ).toBeInTheDocument();
  });

  it('surfaces a name conflict as a toast and keeps the dialog open', async () => {
    const user = userEvent.setup();
    installFetchMock({
      preview: basePreview(),
      confirmStatus: 400,
      confirmError: 'a project named "Imported Co" already exists',
    });
    renderButton();

    await upload(user);
    await screen.findByDisplayValue('Imported Co');
    await user.click(screen.getByRole('button', { name: 'Import' }));

    expect(await screen.findByText('a project named "Imported Co" already exists')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Imported Co')).toBeInTheDocument();
  });

  it('shows the result dialog with notes and opens project settings', async () => {
    const user = userEvent.setup();
    installFetchMock({
      preview: basePreview(),
      confirmResult: {
        project_id: 55,
        name: 'Imported Co',
        notes: ['created 12 tasks', 'skipped 1 duplicate label'],
        created: {
          tasks: 12,
          backlog: 7,
          done: 5,
          skipped: 0,
          repos: 2,
          workflows: 1,
          labels: 3,
          docs: 2,
          memory_files: 4,
          lessons: 0,
          edges: 0,
        },
      },
    });
    renderButton();

    await upload(user);
    await screen.findByDisplayValue('Imported Co');
    await user.click(screen.getByRole('button', { name: 'Import' }));

    expect(screen.getByText('Imported Co', { selector: 'b' })).toBeInTheDocument();
    expect(
      screen.getByText('12 tasks (5 done) · 2 repos · 1 workflow · 3 labels · 2 documents · 4 memory files'),
    ).toBeInTheDocument();
    expect(await screen.findByText('created 12 tasks')).toBeInTheDocument();
    expect(screen.getByText('skipped 1 duplicate label')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Open project settings' }));
    expect(await screen.findByTestId('settings-probe')).toHaveTextContent('55');
  });
});

describe('ExportProjectButton', () => {
  afterEach(() => {
    resetBetweenTests();
    delete (URL as unknown as Record<string, unknown>).createObjectURL;
    delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
  });

  it('changes the tasks filter on the export URL requested', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          headers: { get: () => null },
          blob: async () => new Blob(['{}'], { type: 'application/json' }),
        }) as unknown as Response,
    );
    vi.stubGlobal('fetch', fetchMock);
    const createObjectURL = vi.fn(() => 'blob:mock');
    const revokeObjectURL = vi.fn();
    (URL as unknown as Record<string, unknown>).createObjectURL = createObjectURL;
    (URL as unknown as Record<string, unknown>).revokeObjectURL = revokeObjectURL;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    render(<ExportProjectButton projectId={7} name="Smoke" />);

    await user.click(screen.getByRole('combobox', { name: 'Tasks' }));
    await user.click(await screen.findByRole('option', { name: 'Open tasks only' }));
    await user.click(screen.getByRole('button', { name: /Export project/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/projects/7/export?tasks=open'));
    expect(createObjectURL).toHaveBeenCalled();
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalled());
    clickSpy.mockRestore();
  });
});
