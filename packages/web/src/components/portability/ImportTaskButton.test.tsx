import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectDetail, Repo, TaskImportPreview, TaskImportSuggestion, TaskImportResult } from '../../api';
import { ToastProvider } from '../../ui';
import { ImportTaskButton } from './ImportTaskButton';
import { ExportTaskButton } from './ExportTaskButton';

// Task import is two steps (upload+preview, then confirm) and one thing the export
// side can get wrong the same way a bad import can: a failed request has to reach
// the operator as a toast, never as a silent no-op or a half-open dialog.

function makeRepo(over: Partial<Repo> = {}): Repo {
  return {
    id: 1,
    project_id: 7,
    name: 'repo',
    path: '/tmp/repo',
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
    ...over,
  };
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
    prefix: null,
    default_repo_id: null,
    github_account: null,
  },
  repos: [makeRepo({ id: 1, name: 'backend' }), makeRepo({ id: 2, name: 'frontend' })],
  labels: [],
  members: [],
  workflows: [{ id: 20, name: 'Feature', description: '', source: 'builtin' }],
  spend: 0,
};

function basePreview(over: Partial<TaskImportPreview> = {}): TaskImportPreview {
  return {
    title: 'Fix login bug',
    description: '',
    priority: 'P1',
    repo_hint: 'backend',
    repos_hint: ['backend', 'frontend'],
    workflow_hint: 'Feature',
    labels: ['bug'],
    subtasks: 0,
    plans: 0,
    runs: 0,
    attachments: 0,
    docs: { create: [], existing: [] },
    already_imported: null,
    ...over,
  };
}

function installFetchMock(opts: {
  preview: TaskImportPreview;
  suggested: TaskImportSuggestion;
  uploadStatus?: number;
  uploadError?: string;
  confirmResult?: TaskImportResult;
  onConfirm?: (body: unknown) => void;
}) {
  const fetchMock = vi.fn(async (url: string, init: any = {}) => {
    const method = init.method ?? 'GET';
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (url === '/api/imports' && method === 'POST') {
      if (opts.uploadStatus) return json({ error: opts.uploadError }, opts.uploadStatus);
      return json({ token: 'tok-1', kind: 'task', summary: null });
    }
    if (url === '/api/projects/7/tasks/import/preview?token=tok-1' && method === 'GET') {
      return json({ summary: opts.preview, suggested: opts.suggested });
    }
    if (url === '/api/projects/7/tasks/import' && method === 'POST') {
      opts.onConfirm?.(JSON.parse(init.body));
      return json(opts.confirmResult ?? { task_id: 501, notes: [] });
    }
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderButton(onOpenTask = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ImportTaskButton project={project} onOpenTask={onOpenTask} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return onOpenTask;
}

const resetBetweenTests = () => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
};

const upload = async (user: ReturnType<typeof userEvent.setup>, name = 'task.friday-task.json') => {
  const file = new File(['{}'], name, { type: 'application/json' });
  await user.upload(screen.getByLabelText('Import task file'), file);
};

describe('ImportTaskButton - happy path', () => {
  afterEach(resetBetweenTests);

  it('uploads a file, previews it, and imports with the chosen repos, workflow and docs', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    installFetchMock({
      preview: basePreview({ docs: { create: ['api-spec'], existing: ['brand-kit'] } }),
      suggested: {
        repos: [
          { name: 'backend', repo_id: 1 },
          { name: 'frontend', repo_id: 2 },
        ],
        workflow_id: 20,
      },
      confirmResult: {
        task_id: 501,
        notes: ['created label "bug"', 'created @doc:api-spec'],
        title: 'Fix login bug',
        display: 'FRI-501',
        status: 'backlog',
        created: { subtasks: 0, comments: 0, attachments: 0, docs: 1, labels: 1 },
      },
      onConfirm,
    });
    const onOpenTask = renderButton();

    await upload(user);

    expect(await screen.findByText('Fix login bug')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /Repository for "backend"/ })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /Repository for "frontend"/ })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /Workflow here/ })).toBeInTheDocument();
    expect(screen.getByText(/Documents:/)).toHaveTextContent(
      'Documents: will create @doc:api-spec; already here: @doc:brand-kit',
    );

    await user.click(screen.getByRole('button', { name: 'Import' }));

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0]).toEqual({
      token: 'tok-1',
      repos: [
        { name: 'backend', repo_id: 1 },
        { name: 'frontend', repo_id: 2 },
      ],
      workflow_id: 20,
    });

    expect(await screen.findByText('Imported')).toBeInTheDocument();
    expect(screen.getByText('Fix login bug', { selector: 'b' })).toBeInTheDocument();
    expect(screen.getByText(/is now FRI-501, in Backlog\./)).toBeInTheDocument();
    expect(screen.getByText('1 document · 1 label')).toBeInTheDocument();
    expect(screen.getByText('created label "bug"')).toBeInTheDocument();
    expect(screen.getByText('created @doc:api-spec')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Open task' }));
    expect(onOpenTask).toHaveBeenCalledWith(501);
  });
});

describe('ImportTaskButton - already imported', () => {
  afterEach(resetBetweenTests);

  const alreadyImported = basePreview({
    repos_hint: [],
    workflow_hint: null,
    labels: [],
    already_imported: { task_id: 42, display: 'FRI-42' },
  });

  it('defaults to skipping the existing task and reports it as skipped', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    installFetchMock({
      preview: alreadyImported,
      suggested: { repos: [], workflow_id: null },
      confirmResult: {
        task_id: 42,
        notes: [],
        skipped: true,
        title: 'Fix login bug',
        display: 'FRI-42',
        status: 'backlog',
        created: { subtasks: 0, comments: 0, attachments: 0, docs: 0, labels: 0 },
      },
      onConfirm,
    });
    renderButton();

    await upload(user);
    expect(await screen.findByText(/Already imported as/)).toBeInTheDocument();
    expect(screen.getByText('FRI-42')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Import' }));

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0]).toMatchObject({ skip_if_imported: true });
    expect(await screen.findByText('Skipped')).toBeInTheDocument();
    expect(screen.getByText(/is already here as FRI-42\. Nothing was written\./)).toBeInTheDocument();
  });

  it('imports again as a new task when the existing import is switched off', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    installFetchMock({
      preview: alreadyImported,
      suggested: { repos: [], workflow_id: null },
      confirmResult: {
        task_id: 502,
        notes: [],
        title: 'Fix login bug',
        display: 'FRI-502',
        status: 'backlog',
        created: { subtasks: 0, comments: 0, attachments: 0, docs: 0, labels: 0 },
      },
      onConfirm,
    });
    renderButton();

    await upload(user);
    await screen.findByText(/Already imported as/);

    await user.click(screen.getByRole('combobox', { name: 'How to handle the existing import' }));
    await user.click(await screen.findByRole('option', { name: 'Import again as a new task' }));
    await user.click(screen.getByRole('button', { name: 'Import' }));

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0]).toMatchObject({ skip_if_imported: false });
    expect(await screen.findByText('Imported')).toBeInTheDocument();
  });
});

describe('ImportTaskButton - a bad file', () => {
  afterEach(resetBetweenTests);

  it('shows the server error as a toast and opens no dialog', async () => {
    const user = userEvent.setup();
    installFetchMock({
      preview: basePreview(),
      suggested: { repos: [], workflow_id: null },
      uploadStatus: 400,
      uploadError: 'this file is not a Friday task export',
    });
    renderButton();

    await upload(user, 'not-a-task.txt');

    expect(await screen.findByText('this file is not a Friday task export')).toBeInTheDocument();
    expect(screen.queryByText('Import this task?')).not.toBeInTheDocument();
  });
});

describe('ExportTaskButton', () => {
  afterEach(resetBetweenTests);

  it('requests the task export and toasts the server error on failure', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/tasks/99/export')
        return { ok: false, status: 400, json: async () => ({ error: 'task not found' }) } as Response;
      throw new Error(`unhandled fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ToastProvider>
        <ExportTaskButton taskId={99} title="Fix bug" />
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Export' }));

    expect(fetchMock).toHaveBeenCalledWith('/api/tasks/99/export');
    expect(await screen.findByText('task not found')).toBeInTheDocument();
  });
});
