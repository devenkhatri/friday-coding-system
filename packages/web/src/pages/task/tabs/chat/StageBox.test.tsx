import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { toast as sonnerToast } from 'sonner';
import { StageBox } from './StageBox';
import type { Attachment, Run, StageSayDelivery, StageSayResult, StageState } from '../../../../api';
import { makeAttachment, makeRun, makeStage } from '../../thread/fixtureRows';

// The box for one open stage (docs/task-chat-plan.md, "The box"): one text
// area and one Send button labelled by the stage, and a helper line that says
// what Send would do - live now, held until this stage starts, or a resume
// that restarts whatever comes after it. Mocked the way
// composer/TaskComposer.test.tsx mocks the network, and sonner the way
// NewTaskModal.test.tsx and Docs.test.tsx do, since a real toast needs the
// module mocked rather than a <ToastProvider> mounted just to read a portal.

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  Toaster: () => null,
}));

interface FetchMockOpts {
  sayOk?: boolean;
  delivery?: StageSayDelivery;
  // The task's input files, as the server would list them.
  files?: Attachment[];
}

// The attachment requests behave the way the server does: POST stages a file
// against the task, GET lists them (narrowed to the unsent ones on pending=1),
// and /say marks the files it names as sent.
function installFetchMock(opts: FetchMockOpts = {}) {
  const files = [...(opts.files ?? [])];
  const fetchMock = vi.fn(async (url: string, init: any = {}) => {
    const method = init.method ?? 'GET';
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;

    if (url.startsWith('/api/runs/') && url.endsWith('/say') && method === 'POST') {
      if (opts.sayOk === false) return json({ error: 'Friday could not reach the agent' }, 400);
      const sent = new Set<number>((JSON.parse(init.body) as { attachment_ids?: number[] }).attachment_ids ?? []);
      for (const [i, a] of files.entries()) if (sent.has(a.id)) files[i] = { ...a, sent_at: '2026-01-01T00:00:00Z' };
      const result: StageSayResult = { delivery: opts.delivery ?? 'now', restarted: [] };
      return json(result);
    }
    if (url.startsWith('/api/attachments?owner_kind=task&owner_id=1') && method === 'POST') {
      const saved = makeAttachment({
        id: 100 + files.length,
        filename: String(init.headers?.['x-filename'] ?? 'file'),
        media_type: String(init.headers?.['Content-Type'] ?? 'application/octet-stream'),
        sent_at: null,
      });
      files.push(saved);
      return json(saved);
    }
    if (url.startsWith('/api/attachments') && method === 'GET') {
      const pending = url.includes('&pending=1');
      return json({ attachments: files.filter(a => !pending || a.sent_at == null) });
    }
    // Absorb the refetches invalidateQueries() triggers after every send.
    if (url.startsWith('/api/')) return json({});
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

type FetchMock = ReturnType<typeof installFetchMock>;
const says = (fetchMock: FetchMock) =>
  fetchMock.mock.calls
    .filter(c => String(c[0]).endsWith('/say') && c[1]?.method === 'POST')
    .map(c => JSON.parse(c[1].body));

function renderBox(
  opts: FetchMockOpts & {
    run?: Run;
    stage?: StageState;
    laterStageTitles?: string[];
    blocked?: string;
    autoFocus?: boolean;
    onSent?: (result: StageSayResult) => void;
  } = {},
) {
  const fetchMock = installFetchMock(opts);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <StageBox
          run={opts.run ?? makeRun({ id: 100 })}
          stage={opts.stage ?? makeStage({ id: 'plan', title: 'Plan', status: 'running' })}
          laterStageTitles={opts.laterStageTitles ?? []}
          blocked={opts.blocked}
          autoFocus={opts.autoFocus}
          onSent={opts.onSent}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { fetchMock };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(sonnerToast).mockClear();
});

describe('StageBox - what it says it will do', () => {
  it('labels Send with the stage title', () => {
    renderBox({ stage: makeStage({ title: 'Implement', status: 'running' }) });
    expect(screen.getByRole('button', { name: 'Send to Implement' })).toBeInTheDocument();
  });

  // "Send to Verify in browser" is wider than a phone, and the button ran off
  // the edge of the viewport. Below the sm breakpoint it says just "Send" - the
  // open stage tab and the helper line under the box both already name the
  // stage - while the accessible name keeps naming it for a screen reader.
  it('keeps the stage in the accessible name while the narrow-width label is just Send', () => {
    renderBox({ stage: makeStage({ title: 'Verify in browser', status: 'running' }) });

    const button = screen.getByRole('button', { name: 'Send to Verify in browser' });
    expect(button).toHaveAttribute('aria-label', 'Send to Verify in browser');
    // Both labels are in the DOM; the breakpoint decides which one is painted.
    expect(screen.getByText('Send')).toHaveClass('sm:hidden');
    expect(screen.getByText('Send to Verify in browser')).toHaveClass('max-sm:hidden');
  });

  it('says the message is delivered now while the stage is running', () => {
    renderBox({ stage: makeStage({ status: 'running' }) });
    expect(screen.getByText('Delivered now')).toBeInTheDocument();
  });

  it('says the message is held until this stage starts while pending', () => {
    renderBox({ stage: makeStage({ title: 'Verify', status: 'pending' }) });
    expect(screen.getByText('Held until Verify starts')).toBeInTheDocument();
  });

  it.each(['done', 'failed', 'stopped', 'skipped', 'waiting'])(
    'resumes this stage on %s with nothing later to restart',
    status => {
      renderBox({ stage: makeStage({ status }), laterStageTitles: [] });
      expect(screen.getByText('Resumes this stage')).toBeInTheDocument();
    },
  );

  it('names the one later stage it restarts', () => {
    renderBox({ stage: makeStage({ status: 'done' }), laterStageTitles: ['Verify'] });
    expect(screen.getByText('Resumes this stage and restarts Verify')).toBeInTheDocument();
  });

  it('joins two later stages with "and"', () => {
    renderBox({ stage: makeStage({ status: 'failed' }), laterStageTitles: ['Verify', 'Sync'] });
    expect(screen.getByText('Resumes this stage and restarts Verify and Sync')).toBeInTheDocument();
  });

  it('joins three later stages with commas and a final "and"', () => {
    renderBox({ stage: makeStage({ status: 'stopped' }), laterStageTitles: ['Implement', 'Verify', 'Sync'] });
    expect(screen.getByText('Resumes this stage and restarts Implement, Verify and Sync')).toBeInTheDocument();
  });
});

describe('StageBox - blocked', () => {
  it('disables the box and the button and shows the blocked text', () => {
    renderBox({ blocked: 'Friday is not reachable right now.', stage: makeStage({ status: 'running' }) });

    expect(screen.getByText('Friday is not reachable right now.')).toBeInTheDocument();
    expect(screen.queryByText('Delivered now')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Send to/ })).toBeDisabled();
  });
});

describe('StageBox - sending', () => {
  it('Enter sends the text and clears the box', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox();

    const el = screen.getByRole('textbox');
    await user.type(el, 'ship it{enter}');

    await waitFor(() => expect(says(fetchMock)).toEqual([{ text: 'ship it' }]));
    await waitFor(() => expect(el).toHaveValue(''));
  });

  it('Shift+Enter inserts a newline instead of sending', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox();

    const el = screen.getByRole('textbox');
    await user.type(el, 'line one{Shift>}{enter}{/Shift}line two');

    expect(el).toHaveValue('line one\nline two');
    expect(says(fetchMock)).toHaveLength(0);
  });

  it('does not send an empty or whitespace-only box', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox();

    await user.type(screen.getByRole('textbox'), '   {enter}');

    expect(says(fetchMock)).toHaveLength(0);
  });

  it('sends from the button as well as from the key', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox();

    await user.type(screen.getByRole('textbox'), 'rename the column');
    await user.click(screen.getByRole('button', { name: /^Send to/ }));

    await waitFor(() => expect(says(fetchMock)).toEqual([{ text: 'rename the column' }]));
  });

  it('posts to the stage say route and passes the result to onSent', async () => {
    const user = userEvent.setup();
    const onSent = vi.fn();
    const { fetchMock } = renderBox({
      run: makeRun({ id: 55 }),
      stage: makeStage({ id: 'verify', status: 'running' }),
      onSent,
      delivery: 'now',
    });

    await user.type(screen.getByRole('textbox'), 'looks good{enter}');

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/runs/55/stages/verify/say',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    await waitFor(() => expect(onSent).toHaveBeenCalledWith({ delivery: 'now', restarted: [] }));
  });

  it('toasts when the reply is held for the next stage boundary', async () => {
    const user = userEvent.setup();
    renderBox({ delivery: 'boundary' });

    await user.type(screen.getByRole('textbox'), 'hello{enter}');

    await waitFor(() =>
      expect(sonnerToast).toHaveBeenCalledWith(
        'Held until the next stage boundary: the agent is not reachable right now.',
        expect.anything(),
      ),
    );
  });

  it('does not toast for a delivery other than boundary', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox({ delivery: 'now' });

    await user.type(screen.getByRole('textbox'), 'hello{enter}');

    await waitFor(() => expect(says(fetchMock)).toHaveLength(1));
    expect(sonnerToast).not.toHaveBeenCalled();
  });

  it('toasts the error and keeps the text when the request fails', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox({ sayOk: false });

    const el = screen.getByRole('textbox');
    await user.type(el, 'stop that{enter}');

    await waitFor(() => expect(says(fetchMock)).toHaveLength(1));
    expect(el).toHaveValue('stop that');
    expect(sonnerToast.error).toHaveBeenCalled();
  });
});

// Task #141: the stage box attaches files the way the pre-run composer does -
// uploaded against the task at once, shown in the box's row until they go out,
// and named in the request so the server can hand them to the agent.
describe('StageBox - attachments', () => {
  it('offers the attach and document controls', () => {
    renderBox();
    expect(screen.getByRole('button', { name: /Attach/ })).toBeInTheDocument();
  });

  it('sends the staged files with the words, then drops them from the row', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox();

    const el = screen.getByRole('textbox');
    fireEvent.paste(el, { clipboardData: { files: [new File(['binary'], 'diff.png', { type: 'image/png' })] } });
    expect(await screen.findByAltText('diff.png')).toBeInTheDocument();

    await user.type(el, 'this is what I see{enter}');

    await waitFor(() => expect(says(fetchMock)).toEqual([{ text: 'this is what I see', attachment_ids: [100] }]));
    await waitFor(() => expect(screen.queryByAltText('diff.png')).not.toBeInTheDocument());
  });

  it('leaves out a file that has already gone out', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox({ files: [makeAttachment({ id: 7, filename: 'old.png' })] });

    await user.type(screen.getByRole('textbox'), 'carry on{enter}');

    await waitFor(() => expect(says(fetchMock)).toEqual([{ text: 'carry on' }]));
  });
});

describe('StageBox - autoFocus', () => {
  it('focuses the box on mount when autoFocus is set', async () => {
    renderBox({ autoFocus: true });

    await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus());
  });

  it('leaves the focus alone otherwise', () => {
    renderBox();

    expect(screen.getByRole('textbox')).not.toHaveFocus();
  });
});
