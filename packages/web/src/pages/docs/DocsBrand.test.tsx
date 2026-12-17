import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Docs from './Docs';
import type { BrandPart, Doc } from '../../api';

// The brand kit in the Docs tab: the third list section grouped by part, the
// Start brand kit button, the part controls on upload, and the three renderers
// (SVG, audio, font) in the pane.

const base: Doc = {
  id: 1,
  project_id: 7,
  slug: 'spec',
  title: 'Spec',
  description: '',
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

const brand = (id: number, part: BrandPart, over: Partial<Doc> = {}): Doc => ({
  ...base,
  id,
  slug: `brand-${id}`,
  title: `Brand ${id}`,
  kind: 'brand',
  part,
  attachment_id: id,
  editable: false,
  filename: `f${id}`,
  media_type: 'image/png',
  ...over,
});

const json = (d: unknown, status = 200) => ({ ok: status < 400, status, json: async () => d }) as Response;

function renderPage(
  docs: Doc[],
  entry = '/projects/7/docs',
  extra?: (url: string, init?: RequestInit) => Response | null,
) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const custom = extra?.(url, init);
    if (custom) return custom;
    if (url === '/api/projects/7/docs') return json({ docs });
    const m = /^\/api\/docs\/(\d+)$/.exec(url);
    if (m) return json({ ...(docs.find(d => d.id === Number(m[1])) ?? base), content: '# Notes\n' });
    throw new Error(`unhandled ${init?.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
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
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Docs list sections', () => {
  it('renders Reference, Plans and Brand kit with counts, brand grouped by part', async () => {
    renderPage([
      base,
      { ...base, id: 2, slug: 'plan', title: 'Plan', kind: 'plan' },
      brand(3, 'font'),
      brand(4, 'logo'),
      brand(5, 'logo'),
    ]);
    await screen.findByText('Spec');
    // Section headings are the uppercase divs; the kind toggle also says Reference.
    const heading = (name: string) => screen.getAllByText(name).find(el => el.tagName === 'DIV') as HTMLElement;
    expect(within(heading('Reference')).getByText('1')).toBeInTheDocument();
    expect(within(heading('Plans')).getByText('1')).toBeInTheDocument();
    expect(within(heading('Brand kit')).getByText('3')).toBeInTheDocument();
    // Parts follow BRAND_PARTS order (logo before font), and no notes group is shown.
    const logo = screen.getByText('Logo');
    const font = screen.getByText('Font');
    expect(logo.compareDocumentPosition(font) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Start brand kit/ })).not.toBeInTheDocument();
    // A brand document does not leak into Reference.
    expect(within(heading('Reference')).getByText('1')).toBeInTheDocument();
  });

  it('Start brand kit creates the notes document and opens it', async () => {
    const user = userEvent.setup();
    const notes = brand(9, 'notes', {
      slug: 'brand-notes',
      title: 'Brand notes',
      media_type: 'text/markdown',
      editable: true,
    });
    let created = false;
    const fetchMock = renderPage([base], '/projects/7/docs', (url, init) => {
      if (url === '/api/projects/7/docs/brand-notes' && init?.method === 'POST') {
        created = true;
        return json(notes);
      }
      if (url === '/api/projects/7/docs' && created) return json({ docs: [base, notes] });
      return null;
    });
    await user.click(await screen.findByRole('button', { name: /Start brand kit/ }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects/7/docs/brand-notes',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    expect(await screen.findByLabelText('Document title')).toHaveValue('Brand notes');
    expect(screen.queryByRole('button', { name: /Start brand kit/ })).not.toBeInTheDocument();
  });
});

describe('Brand uploads', () => {
  it('shows the part select once Brand is chosen and sends the part', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPage([base], '/projects/7/docs', (url, init) =>
      url.startsWith('/api/projects/7/docs/upload') && init?.method === 'POST'
        ? json(brand(11, 'logo', { title: 'logo' }))
        : null,
    );
    await screen.findByText('Spec');
    expect(screen.queryByRole('combobox', { name: 'Brand part' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Brand' }));
    await user.click(screen.getByRole('combobox', { name: 'Brand part' }));
    await user.click(await screen.findByRole('option', { name: 'Logo' }));
    await user.upload(screen.getByTestId('doc-upload'), new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([u]) => String(u).startsWith('/api/projects/7/docs/upload'));
      expect(call).toBeTruthy();
      const params = new URL(String(call?.[0]), 'http://x').searchParams;
      expect(params.get('kind')).toBe('brand');
      expect(params.get('part')).toBe('logo');
    });
  });
});

describe('Brand document renderers', () => {
  it('shows an SVG through an img element', async () => {
    renderPage([brand(3, 'logo', { media_type: 'image/svg+xml', filename: 'logo.svg' })], '/projects/7/docs/brand-3');
    const img = await screen.findByRole('img', { name: 'Brand 3' });
    expect(img).toHaveAttribute('src', '/api/attachments/3');
  });

  it('shows audio with a native player', async () => {
    renderPage([brand(3, 'voice', { media_type: 'audio/mpeg', filename: 'vo.mp3' })], '/projects/7/docs/brand-3');
    const audio = await screen.findByLabelText('Brand 3', { selector: 'audio' });
    expect(audio).toHaveAttribute('src', '/api/attachments/3');
    expect(audio).toHaveAttribute('controls');
  });

  it('shows a font as a sample line and removes its @font-face rule on unmount', async () => {
    renderPage([brand(3, 'font', { media_type: 'font/ttf', filename: 'Inter.ttf' })], '/projects/7/docs/brand-3');
    const sample = await screen.findByTestId('font-sample');
    expect(sample.textContent).toContain('The quick brown fox');
    const rule = () =>
      Array.from(document.head.querySelectorAll('style')).find(s => s.textContent?.includes('/api/attachments/3'));
    expect(rule()?.textContent).toContain('@font-face');
    expect(sample.style.fontFamily).toContain('friday-doc-font-3');
    cleanup();
    expect(rule()).toBeUndefined();
  });

  it('edits the part of a brand document in place', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPage([brand(3, 'logo')], '/projects/7/docs/brand-3', (url, init) =>
      url === '/api/docs/3' && init?.method === 'PUT' ? json(brand(3, 'wordmark')) : null,
    );
    await user.click(await screen.findByRole('combobox', { name: 'Brand part' }));
    await user.click(await screen.findByRole('option', { name: 'Wordmark' }));
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([, i]) => i?.method === 'PUT');
      expect(JSON.parse(put?.[1]?.body as string)).toEqual({ part: 'wordmark' });
    });
  });
});
