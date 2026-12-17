import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MentionTextarea } from './DocMention';
import { PromptBox } from './PromptBox';
import { LiveComposer } from './LiveComposer';

// Typing `@` where an agent is addressed lists the project's documents; a pick
// writes @doc:<slug> at the caret, and while the list is open the field's own
// Enter (send) stays out of the way.

const docs = [
  {
    id: 1,
    project_id: 7,
    slug: 'api-spec',
    title: 'API spec',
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
  {
    id: 2,
    project_id: 7,
    slug: 'brand-kit',
    title: 'Brand kit',
    description: 'Logos and colours',
    created_by: 1,
    created_at: '',
    updated_at: '',
    attachment_id: 2,
    filename: 'kit.png',
    media_type: 'image/png',
    bytes: 1,
    editable: false,
  },
];

function installFetchMock(list = docs) {
  const fetchMock = vi.fn(async (url: string, init: any = {}) => {
    const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
    if (url === '/api/projects/7/docs') return json({ docs: list });
    if (url.startsWith('/api/attachments') && (init.method ?? 'GET') === 'GET') return json({ attachments: [] });
    throw new Error(`unhandled fetch: ${init.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function inProject(ui: React.ReactNode, path = '/projects/7/chat') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/projects/:projectId/chat" element={ui} />
          <Route path="/" element={ui} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function Field({ onEnter }: { onEnter?: (v: string) => void }) {
  const [value, setValue] = useState('');
  return (
    <MentionTextarea
      value={value}
      onValueChange={setValue}
      aria-label="Message"
      onKeyDown={e => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          onEnter?.(value);
        }
      }}
    />
  );
}

describe('the @ document picker', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('opens on @, filters as you type, and Enter writes the reference without sending', async () => {
    const user = userEvent.setup();
    installFetchMock();
    const onEnter = vi.fn();
    inProject(<Field onEnter={onEnter} />);

    const box = screen.getByRole('textbox', { name: 'Message' });
    await user.type(box, 'Read @');
    const list = await screen.findByRole('listbox', { name: 'Documents' });
    expect(await screen.findAllByRole('option')).toHaveLength(2);

    await user.type(box, 'bra');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('option', { name: /Brand kit/ })).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{Enter}');
    expect(box).toHaveValue('Read @doc:brand-kit ');
    expect(onEnter).not.toHaveBeenCalled();
    expect(list).not.toBeInTheDocument();

    // With the list closed, Enter is the field's own again.
    await user.keyboard('{Enter}');
    expect(onEnter).toHaveBeenCalledWith('Read @doc:brand-kit ');
  });

  it('arrow keys move the selection and Escape closes without writing anything', async () => {
    const user = userEvent.setup();
    installFetchMock();
    inProject(<Field />);

    const box = screen.getByRole('textbox', { name: 'Message' });
    await user.type(box, '@');
    await screen.findAllByRole('option');
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('option', { name: /Brand kit/ })).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowUp}');
    expect(screen.getByRole('option', { name: /API spec/ })).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(box).toHaveValue('@');
  });

  it('an @ inside a word - an email, an npm scope - does not open the list', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    inProject(<Field />);

    const box = screen.getByRole('textbox', { name: 'Message' });
    await user.type(box, 'mail me@example.com');
    expect(screen.queryByRole('listbox')).toBeNull();
    // The gesture is what triggers the fetch; nothing was fetched for a field nobody used it in.
    expect(fetchMock.mock.calls.some(c => c[0] === '/api/projects/7/docs')).toBe(false);

    // An `@` after a space is the gesture, so the list opens while "friday" is
    // typed - and closes again at the slash, which no slug contains.
    await user.type(box, ' about @friday/web');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(box).toHaveValue('mail me@example.com about @friday/web');
  });

  it('the button opens the full list and a click writes the reference at the caret, spaced from the word before it', async () => {
    const user = userEvent.setup();
    installFetchMock();
    inProject(<Field />);

    const box = screen.getByRole('textbox', { name: 'Message' });
    await user.type(box, 'Follow');
    await user.click(screen.getByRole('button', { name: 'Insert a document reference' }));
    await user.click(await screen.findByRole('option', { name: /API spec/ }));
    expect(box).toHaveValue('Follow @doc:api-spec ');
  });

  it('says where to add documents when the project has none', async () => {
    const user = userEvent.setup();
    installFetchMock([]);
    inProject(<Field />);

    await user.type(screen.getByRole('textbox', { name: 'Message' }), '@');
    expect(await screen.findByText(/No documents in this project yet/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Docs tab' })).toHaveAttribute('href', '/projects/7/docs');
  });

  it('stays out of the way outside a project, where there is nothing to reference', async () => {
    const user = userEvent.setup();
    installFetchMock();
    inProject(<Field />, '/');

    await user.type(screen.getByRole('textbox', { name: 'Message' }), '@');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Insert a document reference' })).toBeNull();
  });
});

describe('the picker on the shared composers', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function ControlledPromptBox({ onSubmit }: { onSubmit: (v: string) => void }) {
    const [value, setValue] = useState('');
    return (
      <PromptBox
        value={value}
        onChange={setValue}
        target={{ ownerKind: 'task', ownerId: 42 }}
        ariaLabel="Prompt"
        onSubmit={onSubmit}
      />
    );
  }

  it('PromptBox lists documents on @ and picking one does not submit', async () => {
    const user = userEvent.setup();
    installFetchMock();
    const onSubmit = vi.fn();
    inProject(<ControlledPromptBox onSubmit={onSubmit} />);

    const box = screen.getByRole('textbox', { name: 'Prompt' });
    await user.type(box, 'See @api');
    await user.click(await screen.findByRole('option', { name: /API spec/ }));
    expect(box).toHaveValue('See @doc:api-spec ');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Insert a document reference' })).toBeInTheDocument();
  });

  it('LiveComposer lists documents on @ and Enter picks instead of sending', async () => {
    const user = userEvent.setup();
    installFetchMock();
    const onSend = vi.fn();
    inProject(<LiveComposer label="Message" placeholder="Say something" helper="" onSend={onSend} />);

    const box = screen.getByRole('textbox', { name: 'Message' });
    await user.type(box, '@brand');
    await screen.findByRole('option', { name: /Brand kit/ });
    await user.keyboard('{Enter}');
    expect(box).toHaveValue('@doc:brand-kit ');
    expect(onSend).not.toHaveBeenCalled();
  });
});
