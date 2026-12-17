import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PromptBox } from './PromptBox';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Attachment } from '../api';

// The composer shared by Quick change and both New task modes. Task #81: it has to
// grow with multi-line text instead of scrolling a fixed box, send on Enter but not
// on Shift+Enter or mid-IME, and turn a pasted or dropped file into a real attachment
// rather than raw text dumped into the box.

function makeAttachment(over: Partial<Attachment> = {}): Attachment {
  return {
    id: 1,
    owner_kind: 'task',
    owner_id: 42,
    bucket: null,
    kind: 'input',
    sha256: 'abc',
    filename: 'screenshot.png',
    media_type: 'image/png',
    bytes: 2048,
    title: null,
    created_by: null,
    created_at: '2026-08-28T00:00:00.000Z',
    ...over,
  };
}

function installFetchMock(opts: { initial?: Attachment[]; uploaded?: Partial<Attachment> } = {}) {
  const fetchMock = vi.fn(async (url: string, init: any = {}) => {
    const method = init.method ?? 'GET';
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (url.startsWith('/api/attachments') && method === 'GET') {
      // Stands in for the real listing endpoint, which returns every attachment an
      // owner has - input and evidence together - unless the caller narrows it.
      const kind = new URLSearchParams(url.split('?')[1] ?? '').get('kind');
      const all = opts.initial ?? [];
      return json({ attachments: kind ? all.filter(a => a.kind === kind) : all });
    }
    if (url.startsWith('/api/attachments') && method === 'POST') return json(makeAttachment(opts.uploaded));
    if (url.startsWith('/api/attachments/') && method === 'DELETE') return json({ ok: true });
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

// PromptBox carries the @ document picker, whose list is a react-query query; no
// Router here means no project, so the picker stays inert and never fetches.
const renderBox = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {ui}
    </QueryClientProvider>,
  );

const resetBetweenTests = () => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
};

// Value lives in a controlled wrapper, same as every real caller (QuickChange, New
// task Auto/Manual) rather than inside PromptBox itself.
function Controlled({ onSubmit, ...rest }: { onSubmit?: (v: string) => void } & Record<string, any>) {
  const [value, setValue] = useState('');
  return (
    <PromptBox
      value={value}
      onChange={setValue}
      target={{ ownerKind: 'task', ownerId: 42 }}
      ariaLabel="Prompt"
      onSubmit={
        onSubmit
          ? (v: string) => {
              onSubmit(v);
              setValue('');
            }
          : undefined
      }
      {...rest}
    />
  );
}

describe('PromptBox — multiline text', () => {
  afterEach(resetBetweenTests);

  it('accepts multi-line text without a submit handler - Enter just writes a newline', async () => {
    const user = userEvent.setup();
    installFetchMock();
    renderBox(<Controlled />);

    const box = screen.getByRole('textbox', { name: 'Prompt' });
    await user.type(box, 'line one{enter}line two');

    expect(box).toHaveValue('line one\nline two');
  });

  it('sends trimmed text on Enter and clears the box', async () => {
    const user = userEvent.setup();
    installFetchMock();
    const onSubmit = vi.fn();
    renderBox(<Controlled onSubmit={onSubmit} />);

    const box = screen.getByRole('textbox', { name: 'Prompt' });
    await user.type(box, '  do the thing  {enter}');

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('do the thing');
    expect(box).toHaveValue('');
  });

  it('inserts a newline on Shift+Enter instead of sending', async () => {
    const user = userEvent.setup();
    installFetchMock();
    const onSubmit = vi.fn();
    renderBox(<Controlled onSubmit={onSubmit} />);

    const box = screen.getByRole('textbox', { name: 'Prompt' });
    await user.type(box, 'line one{Shift>}{enter}{/Shift}line two');

    expect(onSubmit).not.toHaveBeenCalled();
    expect(box).toHaveValue('line one\nline two');
  });

  it('does not send while an IME composition is still open', async () => {
    installFetchMock();
    const onSubmit = vi.fn();
    renderBox(<Controlled onSubmit={onSubmit} />);

    const box = screen.getByRole('textbox', { name: 'Prompt' });
    fireEvent.change(box, { target: { value: 'こんにちは' } });
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(box).toHaveValue('こんにちは');
  });

  it('never sends a blank or whitespace-only box', async () => {
    const user = userEvent.setup();
    installFetchMock();
    const onSubmit = vi.fn();
    renderBox(<Controlled onSubmit={onSubmit} />);

    const box = screen.getByRole('textbox', { name: 'Prompt' });
    await user.type(box, '   {enter}');

    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe('PromptBox — paste and drop to attach', () => {
  afterEach(resetBetweenTests);

  it('attaches a pasted screenshot as a file instead of inserting it as text', async () => {
    const fetchMock = installFetchMock({ uploaded: { id: 5, filename: 'screenshot.png', media_type: 'image/png' } });
    renderBox(<Controlled />);

    const box = screen.getByRole('textbox', { name: 'Prompt' });
    const file = new File(['binary'], 'screenshot.png', { type: 'image/png' });
    fireEvent.paste(box, { clipboardData: { files: [file] } });

    await screen.findByAltText('screenshot.png');
    expect(box).toHaveValue('');

    const upload = fetchMock.mock.calls.find(c => c[0].startsWith('/api/attachments') && c[1]?.method === 'POST');
    expect(upload).toBeTruthy();
    expect(upload![0]).toBe('/api/attachments?owner_kind=task&owner_id=42');
    expect(upload![1].headers['x-filename']).toBe('screenshot.png');
  });

  it('attaches a dropped non-image file the same way', async () => {
    const fetchMock = installFetchMock({ uploaded: { id: 6, filename: 'spec.pdf', media_type: 'application/pdf' } });
    renderBox(<Controlled />);

    const box = screen.getByRole('textbox', { name: 'Prompt' });
    const file = new File(['%PDF-1.4'], 'spec.pdf', { type: 'application/pdf' });
    fireEvent.drop(box, { dataTransfer: { files: [file] } });

    await screen.findByText('spec.pdf');
    const upload = fetchMock.mock.calls.find(c => c[0].startsWith('/api/attachments') && c[1]?.method === 'POST');
    expect(upload).toBeTruthy();
  });

  it('shows attached files as thumbnails the caller can remove', async () => {
    const fetchMock = installFetchMock({ initial: [makeAttachment({ id: 9, filename: 'screenshot.png' })] });
    renderBox(<Controlled />);

    await screen.findByAltText('screenshot.png');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Remove screenshot.png' }));

    await waitFor(() => expect(screen.queryByAltText('screenshot.png')).not.toBeInTheDocument());
    const del = fetchMock.mock.calls.find(c => c[0] === '/api/attachments/9' && c[1]?.method === 'DELETE');
    expect(del).toBeTruthy();
  });
});

// Task #94: a task accumulates two kinds of file and the attach row is only about
// one of them. What a run produced - a recorded flow, a diff stat, a test log - has
// its home inline under the step that produced it and has no business filling the
// composer a person uses to say what to attach to their next instruction.
const RUN_EVIDENCE = [
  makeAttachment({ id: 20, kind: 'evidence', filename: 'flow.webm', media_type: 'video/webm', bytes: 324_000 }),
  makeAttachment({ id: 21, kind: 'evidence', filename: 'final-diff-stat.txt', media_type: 'text/plain', bytes: 202 }),
  makeAttachment({ id: 22, kind: 'evidence', filename: 'step-01.png', media_type: 'image/png', bytes: 27_000 }),
];

describe('PromptBox — run evidence stays out of the attach row', () => {
  afterEach(resetBetweenTests);

  it('lists only the files a person attached, not what past runs produced', async () => {
    installFetchMock({
      initial: [makeAttachment({ id: 19, kind: 'input', filename: 'bug-report.png' }), ...RUN_EVIDENCE],
    });
    renderBox(<Controlled />);

    await screen.findByAltText('bug-report.png');
    expect(screen.queryByText('flow.webm')).not.toBeInTheDocument();
    expect(screen.queryByText('final-diff-stat.txt')).not.toBeInTheDocument();
    expect(screen.queryByAltText('step-01.png')).not.toBeInTheDocument();
  });

  it('shows nothing at all on a task whose only files are run evidence', async () => {
    installFetchMock({ initial: RUN_EVIDENCE });
    renderBox(<Controlled />);

    // The attach button is always there; a thumbnail is not.
    await screen.findByRole('button', { name: /Attach/ });
    await waitFor(() => expect(screen.queryByText('flow.webm')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();
  });

  it('still shows and removes a file attached here on a task that already has evidence', async () => {
    const fetchMock = installFetchMock({
      initial: RUN_EVIDENCE,
      uploaded: { id: 30, kind: 'input', filename: 'mockup.png', media_type: 'image/png' },
    });
    renderBox(<Controlled />);

    const box = screen.getByRole('textbox', { name: 'Prompt' });
    fireEvent.paste(box, { clipboardData: { files: [new File(['binary'], 'mockup.png', { type: 'image/png' })] } });

    await screen.findByAltText('mockup.png');
    expect(screen.queryByText('flow.webm')).not.toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole('button', { name: 'Remove mockup.png' }));
    await waitFor(() => expect(screen.queryByAltText('mockup.png')).not.toBeInTheDocument());
    expect(fetchMock.mock.calls.find(c => c[0] === '/api/attachments/30' && c[1]?.method === 'DELETE')).toBeTruthy();
  });
});
