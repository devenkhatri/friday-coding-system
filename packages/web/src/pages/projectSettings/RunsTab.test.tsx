import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Runs from './RunsTab';
import type { ModelEntry, ProjectDetail } from '../../api';

// Settings > Runs > Merge method: a per-project choice saved the moment it is made.

const MODELS: ModelEntry[] = [{ value: 'sonnet', label: 'Sonnet (latest)' }];

function makeProject(
  mergeMethod: 'squash' | 'merge' | 'rebase' | undefined,
  autoMerge?: boolean,
  caps: { turns?: number | null; hours?: number | null } = {},
): ProjectDetail {
  return {
    project: {
      id: 7,
      name: 'Smoke',
      role: 'admin',
      auto_run: false,
      max_concurrent: 2,
      max_run_cost: 0,
      auto_approve_plans: false,
      path: 'C:\proj\Smoke',
      prefix: null,
      default_repo_id: null,
      github_account: null,
      merge_method: mergeMethod,
      auto_merge: autoMerge,
      autopilot_max_turns: caps.turns,
      autopilot_max_hours: caps.hours,
    },
    repos: [],
    labels: [],
    members: [],
    workflows: [],
    spend: 0,
  };
}

function install(failPatch = false) {
  const patches: unknown[] = [];
  const reply = (status: number, data: unknown) =>
    ({ ok: status < 400, status, json: async () => data }) as unknown as Response;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/models') return reply(200, { models: MODELS, syncAvailable: false });
      if (url.startsWith('/api/projects/7') && method === 'PATCH') {
        patches.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        return failPatch ? reply(400, { error: 'nope' }) : reply(200, { ok: true });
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
      <MemoryRouter initialEntries={['/projects/7/settings/runs']}>
        <Routes>
          <Route path="/projects/:projectId/settings/:tab" element={<Outlet context={project} />}>
            <Route index element={<Runs />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('the merge method in project settings', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('defaults to squash and saves the method a person picks', async () => {
    const patches = install();
    const user = userEvent.setup();
    renderTab(makeProject(undefined));

    const select = await screen.findByRole('combobox', { name: /merge method/i });
    expect(select).toHaveTextContent('squash');
    await user.click(select);
    await user.click(await screen.findByRole('option', { name: /^rebase/ }));
    expect(patches.at(-1)).toEqual({ merge_method: 'rebase' });
  });

  it('keeps the shown method when the save fails', async () => {
    install(true);
    const user = userEvent.setup();
    renderTab(makeProject('merge'));

    const select = await screen.findByRole('combobox', { name: /merge method/i });
    await user.click(select);
    await user.click(await screen.findByRole('option', { name: /^rebase/ }));
    expect(await screen.findByRole('combobox', { name: /merge method/i })).toHaveTextContent('merge');
  });
});

describe('auto-merge in project settings', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('is off by default and saves the switch the moment it is flipped', async () => {
    const patches = install();
    const user = userEvent.setup();
    renderTab(makeProject(undefined));

    const select = await screen.findByRole('combobox', { name: /^auto-merge/i });
    expect(select).toHaveTextContent('off');
    await user.click(select);
    await user.click(await screen.findByRole('option', { name: /^on/ }));
    expect(patches.at(-1)).toEqual({ auto_merge: true });
  });

  it('shows on when the project has it on', async () => {
    install();
    renderTab(makeProject('squash', true));
    expect(await screen.findByRole('combobox', { name: /^auto-merge/i })).toHaveTextContent('on');
  });
});

describe('the Autopilot feature caps in project settings', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('render off by default and save the cap a person picks', async () => {
    const patches = install();
    const user = userEvent.setup();
    renderTab(makeProject(undefined));

    const turns = await screen.findByRole('combobox', { name: /feature turn cap/i });
    expect(turns).toHaveTextContent('off');
    await user.click(turns);
    await user.click(await screen.findByRole('option', { name: /^500 turns/ }));
    expect(patches.at(-1)).toEqual({ autopilot_max_turns: 500 });

    await user.click(await screen.findByRole('combobox', { name: /feature time cap/i }));
    await user.click(await screen.findByRole('option', { name: /^8 hours/ }));
    expect(patches.at(-1)).toEqual({ autopilot_max_hours: 8 });
  });

  it('show the saved caps, including one that is not a preset, and clear one back to null', async () => {
    const patches = install();
    const user = userEvent.setup();
    renderTab(makeProject('squash', false, { turns: 777, hours: 4 }));

    const turns = await screen.findByRole('combobox', { name: /feature turn cap/i });
    expect(turns).toHaveTextContent('777 turns');
    expect(await screen.findByRole('combobox', { name: /feature time cap/i })).toHaveTextContent('4 hours');
    await user.click(turns);
    await user.click(await screen.findByRole('option', { name: /^off/ }));
    expect(patches.at(-1)).toEqual({ autopilot_max_turns: null });
  });

  it('says "1 turn" and "1 hour" in the singular for a cap of one', async () => {
    install();
    renderTab(makeProject('squash', false, { turns: 1, hours: 1 }));

    expect(await screen.findByRole('combobox', { name: /feature turn cap/i })).toHaveTextContent(/^1 turn$/);
    expect(await screen.findByRole('combobox', { name: /feature time cap/i })).toHaveTextContent(/^1 hour$/);
  });
});
