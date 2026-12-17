import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Docs from './Docs';
import type { Doc } from '../../api';

// Below the lg breakpoint the list and the pane no longer sit side by side -
// there is no room for both, and an empty "Pick a document" pane squeezed
// beside the list looks broken at phone width. Below lg only one shows: the
// list until a document is open, then the pane alone with a back control.
// Tailwind's `lg:` classes are not evaluated by jsdom, so this asserts the
// classes that drive that behavior rather than a computed layout.

const doc: Doc = {
  id: 1,
  project_id: 7,
  slug: 'spec',
  title: 'Spec',
  description: 'The spec',
  created_by: null,
  created_at: '',
  updated_at: '',
  attachment_id: null,
  filename: 'spec.md',
  media_type: 'text/markdown',
  bytes: 12,
  editable: true,
  kind: 'reference',
  part: null,
  umbrella_task_id: null,
  breaking_session_id: null,
  plan_state: 'not_broken_down',
  umbrella: null,
};

const json = (d: unknown, status = 200) => ({ ok: status < 400, status, json: async () => d }) as Response;

function renderPage(entry = '/projects/7/docs') {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/projects/7/docs') return json({ docs: [doc] });
      if (url === '/api/docs/1') return json({ ...doc, content: '# Spec\n' });
      throw new Error(`unhandled GET ${url}`);
    }),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/projects/:projectId" element={<Outlet context={undefined} />}>
            <Route path="docs" element={<Docs />} />
            <Route path="docs/:slug" element={<Docs />} />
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

describe('Docs, below the lg breakpoint', () => {
  it('shows only the list, full width, when no document is open', async () => {
    renderPage();
    const list = await screen.findByPlaceholderText('Search documents');
    // The list's own wrapper stays visible (no max-lg:hidden); the pane's
    // wrapper is the one that collapses below lg since nothing is open.
    expect(list.closest('.max-lg\\:hidden')).toBeNull();
    expect(screen.getByText('Pick a document').closest('.max-lg\\:hidden')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /Back to docs/ })).not.toBeInTheDocument();
  });

  it('shows only the pane, with a back control, once a document is open', async () => {
    renderPage('/projects/7/docs/spec');
    const back = await screen.findByRole('button', { name: /Back to docs/ });
    expect(back).toBeInTheDocument();
    // The list's wrapper is the one that collapses now that a document is open.
    const search = screen.getByPlaceholderText('Search documents');
    expect(search.closest('.max-lg\\:hidden')).not.toBeNull();
  });

  it('the back control returns to the list', async () => {
    const user = userEvent.setup();
    renderPage('/projects/7/docs/spec');
    await user.click(await screen.findByRole('button', { name: /Back to docs/ }));
    await screen.findByText('Pick a document');
    expect(screen.queryByRole('button', { name: /Back to docs/ })).not.toBeInTheDocument();
  });
});
