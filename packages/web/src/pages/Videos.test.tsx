import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Routes, Route, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast as sonnerToast } from 'sonner';
import Videos from './Videos';
import type { Doc, ProjectDetail, VideoCard } from '../api';

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  Toaster: () => null,
}));

// The task page has its own tests; here it only has to show that it opened.
vi.mock('./TaskModal', () => ({
  default: ({ taskId }: { taskId: number }) => <div data-testid="task-modal">task {taskId}</div>,
}));

const project = {
  project: { id: 7, name: 'Smoke', role: 'admin', prefix: 'FRI' },
  repos: [],
  labels: [],
  members: [],
  workflows: [],
  spend: 0,
} as unknown as ProjectDetail;

const card = (overrides: Partial<VideoCard>): VideoCard => ({
  task_id: 1,
  task_number: 1,
  title: 'Launch video',
  status: 'storyboard_ready',
  status_label: 'Storyboard ready for you',
  still_attachment_id: null,
  created_at: '2026-09-01T00:00:00.000Z',
  updated_at: '2026-09-01T00:00:00.000Z',
  ...overrides,
});

const brandDoc = { id: 1, slug: 'brand', title: 'Brand', kind: 'brand' } as unknown as Doc;

function install(opts: { cards?: VideoCard[]; docs?: Doc[]; createFails?: boolean } = {}) {
  const posts: unknown[] = [];
  const fetchMock = vi.fn(async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? 'GET';
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (url === '/api/projects/7/videos' && method === 'GET') return json(opts.cards ?? []);
    if (url === '/api/projects/7/videos' && method === 'POST') {
      posts.push(JSON.parse(init.body ?? '{}'));
      return opts.createFails
        ? json({ error: 'no video workflow' }, 400)
        : json({ task_id: 42, task_number: 3, run_ids: [9] });
    }
    if (url === '/api/projects/7/docs') return json({ docs: opts.docs ?? [] });
    if (url.startsWith('/api/attachments?')) return json({ attachments: [] });
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { posts };
}

function Location() {
  const loc = useLocation();
  return <div data-testid="location">{loc.pathname + loc.search}</div>;
}

function renderVideos(path = '/projects/7/videos') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<Outlet context={project} />}>
            <Route
              path="/projects/:projectId/videos"
              element={
                <>
                  <Videos />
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('Videos page', () => {
  it('lists cards newest first with their status word and a placeholder before a cut', async () => {
    install({
      docs: [brandDoc],
      cards: [
        card({ task_id: 1, title: 'Older', updated_at: '2026-09-01T00:00:00.000Z' }),
        card({
          task_id: 2,
          title: 'Newer',
          status: 'cut_ready',
          status_label: 'Cut ready for you',
          still_attachment_id: 55,
          updated_at: '2026-09-02T00:00:00.000Z',
        }),
      ],
    });
    renderVideos();
    const buttons = await screen.findAllByRole('button', { name: /Older|Newer/ });
    expect(buttons[0]).toHaveTextContent('Newer');
    expect(buttons[0]).toHaveTextContent('Cut ready for you');
    expect(screen.getByAltText('First still of Newer')).toHaveAttribute('src', '/api/attachments/55');
    expect(screen.getByLabelText('No cut yet')).toBeInTheDocument();
  });

  it('opens the task page when a card is pressed', async () => {
    install({ docs: [brandDoc], cards: [card({ task_id: 5 })] });
    renderVideos();
    await userEvent.click(await screen.findByRole('button', { name: /Launch video/ }));
    expect(await screen.findByTestId('task-modal')).toHaveTextContent('task 5');
    expect(screen.getByTestId('location')).toHaveTextContent('?task=5');
  });

  it('shows the brand kit banner only when there is no brand document', async () => {
    install({ docs: [] });
    renderVideos();
    const link = await screen.findByRole('link', { name: 'Docs' });
    expect(link).toHaveAttribute('href', '/projects/7/docs');
    expect(screen.getByRole('button', { name: /Generate/ })).toBeDisabled();
    cleanup();
    install({ docs: [brandDoc] });
    renderVideos();
    await screen.findByText('No videos yet');
    expect(screen.queryByRole('link', { name: 'Docs' })).toBeNull();
  });

  it('Generate posts the ask with the chips appended and opens the new task', async () => {
    const { posts } = install({ docs: [brandDoc] });
    renderVideos();
    await userEvent.type(await screen.findByLabelText('Describe the video'), 'A launch video');
    await userEvent.click(screen.getByRole('button', { name: '9:16' }));
    await userEvent.click(screen.getByRole('button', { name: '30 s' }));
    await userEvent.click(screen.getByRole('button', { name: /Generate/ }));
    await waitFor(() => expect(screen.getByTestId('task-modal')).toHaveTextContent('task 42'));
    expect(posts).toHaveLength(1);
    const body = posts[0] as { text: string; attachment_bucket: string };
    expect(body.text).toBe('A launch video\n\nFormat: 9:16. Length: about 30 seconds.');
    expect(body.attachment_bucket).toBeTruthy();
  });

  it('toasts the error and keeps the prompt when Generate fails', async () => {
    install({ docs: [brandDoc], createFails: true });
    renderVideos();
    const box = await screen.findByLabelText('Describe the video');
    await userEvent.type(box, 'A launch video');
    await userEvent.click(screen.getByRole('button', { name: /Generate/ }));
    await waitFor(() => expect(sonnerToast.error).toHaveBeenCalled());
    expect(box).toHaveValue('A launch video');
    expect(screen.queryByTestId('task-modal')).toBeNull();
  });
});
