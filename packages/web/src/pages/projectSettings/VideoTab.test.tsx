import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import VideoTab from './VideoTab';
import type { MediaModel, MediaProviderStatus, ProjectDetail, ProjectVideoSettings } from '../../api';

// The project's Video tab: one select per capability over the connected
// providers' models, a default voice, and the budget per run.

const provider = (id: MediaProviderStatus['id'], label: string, connected: boolean): MediaProviderStatus => ({
  id,
  label,
  capabilities: [],
  fields: [],
  configured: connected,
  available: true,
  connected,
});

const model = (p: MediaModel['provider'], capability: MediaModel['capability'], id: string, label: string, price = 0) =>
  ({
    provider: p,
    capability,
    model: id,
    resolution: null,
    unit: capability === 'voice' ? 'kchar' : 'second',
    price_usd: price,
    label,
    seen: '2026-09-30',
    confirmed: true,
  }) as MediaModel;

const PROVIDERS = [
  provider('elevenlabs', 'ElevenLabs', true),
  provider('google', 'Google', false),
  provider('fake', 'Dry run', true),
];
const MODELS: MediaModel[] = [
  model('fake', 'clip', 'fake-clip', 'Dry run clip'),
  model('fake', 'voice', 'fake-voice', 'Dry run voice'),
  model('elevenlabs', 'voice', 'eleven_v3', 'Eleven v3', 0.08),
  model('elevenlabs', 'music', 'music_v1', 'Eleven Music v1', 0.15),
  { ...model('elevenlabs', 'music', 'sound_effects', 'Sound effects', 0.12), sound_effect: true },
  model('google', 'clip', 'veo-3.1', 'Veo 3.1', 0.4),
];

function makeProject(video: ProjectVideoSettings | undefined, role: 'admin' | 'member' = 'admin'): ProjectDetail {
  return {
    project: {
      id: 7,
      name: 'Smoke',
      role,
      auto_run: false,
      max_concurrent: 2,
      max_run_cost: 0,
      auto_approve_plans: false,
      path: 'C:\\proj\\Smoke',
      prefix: null,
      default_repo_id: null,
      github_account: null,
      video,
    },
    repos: [],
    labels: [],
    members: [],
    workflows: [],
    spend: 0,
  };
}

function install() {
  const patches: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const reply = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
      if (url === '/api/media-providers') return reply({ providers: PROVIDERS, models: MODELS });
      if (url === '/api/projects/7' && method === 'PATCH') {
        patches.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        return reply({ ok: true });
      }
      throw new Error(`unhandled fetch: ${method} ${url}`);
    }),
  );
  return patches;
}

function renderTab(project: ProjectDetail) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/projects/7/settings/video']}>
        <Routes>
          <Route path="/projects/:projectId/settings/:tab" element={<Outlet context={project} />}>
            <Route index element={<VideoTab />} />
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

// The select is a Radix listbox: open it to read or choose an option.
async function optionsOf(user: ReturnType<typeof userEvent.setup>, name: string): Promise<string[]> {
  await user.click(screen.getByRole('combobox', { name }));
  const labels = (await screen.findAllByRole('option')).map(o => o.textContent ?? '');
  await user.keyboard('{Escape}');
  return labels;
}

async function choose(user: ReturnType<typeof userEvent.setup>, name: string, option: string) {
  await user.click(screen.getByRole('combobox', { name }));
  await user.click(await screen.findByRole('option', { name: option }));
}

describe('the Video tab in project settings', () => {
  it('offers only connected providers, no sound-effect models, and the default budget', async () => {
    install();
    const user = userEvent.setup();
    renderTab(makeProject(undefined));

    await screen.findByRole('combobox', { name: 'Footage' });
    expect(await optionsOf(user, 'Footage')).toEqual(['Not chosen', 'Dry run - clip']);
    expect(await optionsOf(user, 'Voice')).toEqual([
      'Not chosen',
      'Dry run - voice',
      'ElevenLabs - Eleven v3 ($0.08 per 1,000 characters)',
    ]);
    expect(await optionsOf(user, 'Music')).toEqual(['Not chosen', 'ElevenLabs - Eleven Music v1 ($0.15 per second)']);
    expect(screen.getByRole('spinbutton', { name: 'Budget per run' })).toHaveValue(10);
    expect(screen.getByRole('button', { name: 'Save video settings' })).toBeDisabled();
  });

  it('saves the choices, the voice and the budget as one object', async () => {
    const patches = install();
    const user = userEvent.setup();
    renderTab(makeProject(undefined));

    await screen.findByRole('combobox', { name: 'Voice' });
    await choose(user, 'Voice', 'ElevenLabs - Eleven v3 ($0.08 per 1,000 characters)');
    await user.type(screen.getByRole('textbox', { name: 'Default voice' }), 'rachel');
    await choose(user, 'Footage', 'Dry run - clip');
    const budget = screen.getByRole('spinbutton', { name: 'Budget per run' });
    await user.clear(budget);
    await user.type(budget, '25');
    await user.click(screen.getByRole('button', { name: 'Save video settings' }));

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({
      video: {
        footage: { provider: 'fake', model: 'fake-clip' },
        stills: null,
        voice: { provider: 'elevenlabs', model: 'eleven_v3', voice_id: 'rachel' },
        music: null,
        budget_usd: 25,
      },
    });
  });

  it('shows what the project saved, and a member cannot change it', async () => {
    install();
    renderTab(
      makeProject(
        {
          footage: null,
          stills: null,
          voice: { provider: 'elevenlabs', model: 'eleven_v3', voice_id: 'rachel' },
          music: null,
          budget_usd: 3,
        },
        'member',
      ),
    );

    const voice = await screen.findByRole('combobox', { name: 'Voice' });
    expect(voice).toHaveTextContent('ElevenLabs - Eleven v3');
    expect(voice).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'Default voice' })).toHaveValue('rachel');
    expect(screen.getByRole('spinbutton', { name: 'Budget per run' })).toHaveValue(3);
    expect(screen.queryByRole('button', { name: 'Save video settings' })).not.toBeInTheDocument();
  });
});
