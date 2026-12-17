import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import SystemSettings from '../SystemSettings';
import type { ClaudeUsage, MediaProviderStatus, MediaProviderTestResult, MediaUsage, ProjectUsage } from '../../api';

// Settings > Integrations > Media providers and the media spend on Settings >
// Usage (docs/video-plan.md, Sub-project 4, step 15).

const me = vi.hoisted(() => ({
  id: 1,
  email: 'owner@example.com',
  name: 'Ada Lovelace',
  role: 'owner',
  avatar_color: '#6e8bff',
}));
vi.mock('../../App', () => ({ useUser: () => me }));

const status = (id: MediaProviderStatus['id'], patch: Partial<MediaProviderStatus> = {}): MediaProviderStatus => ({
  id,
  label: id,
  capabilities: ['clip'],
  fields: [],
  configured: false,
  available: false,
  connected: false,
  ...patch,
});

const PROVIDERS: MediaProviderStatus[] = [
  status('google', { label: 'Google', fields: ['gemini_api_key'], configured: true, available: true, connected: true }),
  status('kling', { label: 'Kling', fields: ['kling_access_key', 'kling_secret_key'] }),
  status('local', {
    label: 'Local',
    fields: ['comfyui_url', 'local_speech_url'],
    capabilities: ['clip', 'voice'],
    configured: true,
    available: true,
    connected: true,
  }),
  status('fake', { label: 'Dry run', connected: true, available: true }),
];

const USAGE: ClaudeUsage = {
  since: '2026-09-05T00:00:00.000Z',
  active_runs: 0,
  today: { cost_usd: 0, runs: 0, chats: 0 },
  total: { cost_usd: 0, runs: 0, chats: 0 },
  plan_limits: { plan: null, buckets: [], unavailable: null },
};
const PROJECT_USAGE: ProjectUsage = { since_7d: '', since_30d: '', projects: [] };
const MEDIA_USAGE: MediaUsage = {
  totals: { total_usd: 7.5, month_usd: 7.5, week_usd: 4, today_usd: 1.25, jobs: 5 },
  by_provider: [
    { provider: 'google', total_usd: 6, month_usd: 6, week_usd: 3, today_usd: 1, jobs: 3 },
    { provider: 'elevenlabs', total_usd: 1.5, month_usd: 1.5, week_usd: 1, today_usd: 0.25, jobs: 2 },
  ],
  by_project: [
    { project_id: 1, project_name: 'Friday', total_usd: 7.5, month_usd: 7.5, week_usd: 4, today_usd: 1.25, jobs: 5 },
  ],
  by_day: [
    { day: '2026-09-30', cost_usd: 1.25 },
    { day: '2026-09-29', cost_usd: 6.25 },
  ],
};

function install(tests: Record<string, MediaProviderTestResult> = {}) {
  const settings: Record<string, string> = { marketplace_url: '', gemini_api_key: '********', comfyui_url: '' };
  const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
  const fetchMock = vi.fn(async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? 'GET';
    if (url === '/api/settings' && method === 'GET') return json(settings);
    if (url === '/api/media-providers') return json({ providers: PROVIDERS, models: [] });
    const test = /^\/api\/media-providers\/(\w+)\/test$/.exec(url);
    if (test && method === 'POST') return json(tests[test[1]] ?? { ok: false, available: false, message: 'none' });
    if (url === '/api/usage') return json(USAGE);
    if (url === '/api/usage/projects') return json(PROJECT_USAGE);
    if (url === '/api/usage/media') return json(MEDIA_USAGE);
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderPage(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/settings/:tab" element={<SystemSettings />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Media providers section', () => {
  it('shows one row per provider with its key fields, masked, and none for Dry run', async () => {
    install();
    renderPage('/settings/integrations');

    const google = await screen.findByTestId('media-provider-google');
    const key = within(google).getByLabelText('Google API key');
    expect(key).toHaveAttribute('type', 'password');
    expect(key).toHaveValue('********');
    expect(google).toHaveTextContent(/no free tier/i);

    const kling = screen.getByTestId('media-provider-kling');
    expect(within(kling).getByLabelText('Kling Access key')).toBeInTheDocument();
    expect(within(kling).getByLabelText('Kling Secret key')).toHaveAttribute('type', 'password');
    expect(within(kling).getByTestId('media-status-kling')).toHaveTextContent('No key set.');

    const local = screen.getByTestId('media-provider-local');
    expect(within(local).getByLabelText('Local ComfyUI URL')).toHaveAttribute('type', 'text');
    expect(within(local).getByLabelText('Local Speech URL')).toBeInTheDocument();
    expect(screen.queryByTestId('media-provider-fake')).not.toBeInTheDocument();
  });

  it('Test calls the server for that provider and shows the answer in its status line', async () => {
    const fetchMock = install({
      google: { ok: true, available: true, message: 'Key accepted.' },
      kling: { ok: false, available: false, message: 'Kling is not available yet: no driver.' },
      local: {
        ok: false,
        available: false,
        message: 'Local is not available yet.',
        urls: [
          { key: 'comfyui_url', ok: true, message: 'Answered (HTTP 200).' },
          { key: 'local_speech_url', ok: false, message: 'No answer: connection refused' },
        ],
      },
    });
    const user = userEvent.setup();
    renderPage('/settings/integrations');

    await user.click(await screen.findByRole('button', { name: 'Test Google' }));
    await waitFor(() => expect(screen.getByTestId('media-status-google')).toHaveTextContent('Key accepted.'));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/media-providers/google/test',
      expect.objectContaining({ method: 'POST' }),
    );

    await user.click(screen.getByRole('button', { name: 'Test Kling' }));
    await waitFor(() => expect(screen.getByTestId('media-status-kling')).toHaveTextContent(/not available yet/i));

    await user.click(screen.getByRole('button', { name: 'Test Local' }));
    const line = await screen.findByTestId('media-status-local');
    await waitFor(() => expect(line).toHaveTextContent('ComfyUI URL: Answered (HTTP 200).'));
    expect(line).toHaveTextContent('Speech URL: No answer: connection refused');
  });

  it('says configured until a Test answers, and connected only after one does', async () => {
    install({
      google: { ok: true, available: true, message: 'Key accepted.' },
      local: { ok: false, available: true, message: 'Nothing answered.' },
    });
    const user = userEvent.setup();
    renderPage('/settings/integrations');

    const google = await screen.findByTestId('media-provider-google');
    const local = screen.getByTestId('media-provider-local');
    expect(google).toHaveTextContent('configured');
    expect(local).toHaveTextContent('configured');
    expect(local).not.toHaveTextContent('connected');

    await user.click(screen.getByRole('button', { name: 'Test Local' }));
    await waitFor(() => expect(screen.getByTestId('media-status-local')).toHaveTextContent('Nothing answered.'));
    expect(local).toHaveTextContent('configured');
    expect(local).not.toHaveTextContent('connected');

    await user.click(screen.getByRole('button', { name: 'Test Google' }));
    await waitFor(() => expect(google).toHaveTextContent('connected'));
    expect(google).not.toHaveTextContent('configured');
  });

  it('holds Test while a key is typed but not saved, since Test checks what is saved', async () => {
    install();
    const user = userEvent.setup();
    renderPage('/settings/integrations');

    const test = await screen.findByRole('button', { name: 'Test Kling' });
    expect(test).toBeEnabled();
    await user.type(screen.getByLabelText('Kling Access key'), 'abc');
    expect(test).toBeDisabled();
  });
});

describe('Media spend in Usage', () => {
  it('shows media spend per provider, per project and per day', async () => {
    install();
    renderPage('/settings/usage');

    expect(await screen.findByTestId('media-spend-total')).toHaveTextContent('$7.50 all time');
    const provider = screen.getByTestId('media-spend-provider');
    expect(within(provider).getByText('Google').closest('tr')).toHaveTextContent('$6.00');
    expect(within(provider).getByText('ElevenLabs').closest('tr')).toHaveTextContent('$1.50');
    expect(within(screen.getByTestId('media-spend-project')).getByText('Friday').closest('tr')).toHaveTextContent(
      '$7.50',
    );
    expect(within(screen.getByTestId('media-spend-day')).getByText('2026-09-29').closest('tr')).toHaveTextContent(
      '$6.25',
    );
  });
});
