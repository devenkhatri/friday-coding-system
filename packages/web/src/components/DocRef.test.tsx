import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MarkdownView } from '../ui';

// A reference written as @doc:<slug> renders as a chip that links to the document,
// named after it; an unknown slug is visibly broken; and a reference quoted in code
// stays literal, because code is where you talk *about* the syntax.

const docs = [
  {
    id: 1,
    project_id: 7,
    slug: 'api-spec',
    title: 'API Spec',
    description: 'What the API returns',
    created_by: 1,
    created_at: '',
    updated_at: '',
    attachment_id: 1,
    filename: 'api.md',
    media_type: 'text/markdown',
    bytes: 1,
    editable: true,
  },
];

function installFetchMock() {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/projects/7/docs') return { ok: true, status: 200, json: async () => ({ docs }) } as Response;
    throw new Error(`unhandled fetch: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const text =
  'Read @doc:api-spec first, keep `@doc:quoted` literal, and @doc:missing is unknown. Also [a link](https://example.com).';

describe('doc references in markdown', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('links a known reference to its document by title and flags an unknown one', async () => {
    installFetchMock();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/projects/7/board']}>
          <Routes>
            <Route path="/projects/:projectId/board" element={<MarkdownView text={text} mode="preview" />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const known = await screen.findByRole('link', { name: /API Spec/ });
    expect(known).toHaveAttribute('href', '/projects/7/docs/api-spec');
    expect(known).toHaveAttribute('title', 'What the API returns');

    const missing = screen.getByRole('link', { name: '@doc:missing' });
    expect(missing).toHaveAttribute('href', '/projects/7/docs/missing');
    expect(missing).toHaveAttribute('title', 'No document called @doc:missing in this project');
    expect(missing.className).toContain('text-warn');

    const quoted = screen.getByText('@doc:quoted');
    expect(quoted.tagName).toBe('CODE');
    expect(screen.getByRole('link', { name: 'a link' })).toHaveAttribute('href', 'https://example.com');
  });

  it('renders a plain chip outside a project route, where there is nothing to link to', () => {
    installFetchMock();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/']}>
          <MarkdownView text="See @doc:api-spec." mode="preview" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText('@doc:api-spec')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('leaves raw mode alone', () => {
    render(<MarkdownView text="See @doc:api-spec." mode="raw" />);
    expect(screen.getByText('See @doc:api-spec.')).toBeInTheDocument();
  });
});
