import { useEffect, useState, type ReactNode } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AssistantProvider } from './AssistantProvider';
import { registerDraftDialog } from './draftDialog';
import type { AssistantBrainStatus } from '../api';

// The typed path of the assistant: open with Ctrl+K, say something, see what
// Friday did as chips, and get navigated where it said. Voice is the same loop
// with the microphone feeding the same send(), and jsdom has no microphone.

function Where() {
  const loc = useLocation();
  return (
    <div data-testid="where">
      {loc.pathname}
      {loc.search}
    </div>
  );
}

// A page like any other: a menu that has to be opened, something destructive,
// and something the page keeps to itself.
function Page() {
  const [menu, setMenu] = useState(false);
  const [done, setDone] = useState(false);
  return (
    <div>
      <button onClick={() => setMenu(true)}>Task actions</button>
      {menu && (
        <button role="menuitem" onClick={() => setDone(true)}>
          Duplicate task
        </button>
      )}
      <button>Delete task</button>
      <button data-assistant="never">Run everything</button>
      <button disabled>Rename</button>
      {done && <div>duplicated</div>}
    </div>
  );
}

// A page that navigates to a route whose content is not there the instant the
// route changes - a data fetch, in real life - so a click aimed at it has to
// wait for it to actually render (step 6.3), not just for the URL to change.
function DeferredPage() {
  const loc = useLocation();
  const [ready, setReady] = useState(false);
  const [pressed, setPressed] = useState(false);
  useEffect(() => {
    if (loc.pathname !== '/projects/7/tasks') return;
    // Longer than clickByLabel's ordinary 1.5s wait, so this only passes when
    // the deferred click is actually given the longer one.
    const t = setTimeout(() => setReady(true), 2000);
    return () => clearTimeout(t);
  }, [loc.pathname]);
  if (loc.pathname !== '/projects/7/tasks') return null;
  if (!ready) return <div>Loading tasks…</div>;
  return pressed ? <div>generating</div> : <button onClick={() => setPressed(true)}>Generate with AI</button>;
}

// The board in miniature: a column with more in it than fits, and one without.
// jsdom has no layout, so the overflow has to be stated.
function Columns() {
  const measure = (el: HTMLDivElement | null, scrollHeight: number) => {
    if (!el) return;
    Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: 300, configurable: true });
    el.scrollTo = ((opts: ScrollToOptions) => {
      el.scrollTop = opts.top ?? 0;
    }) as HTMLElement['scrollTo'];
  };
  return (
    <main>
      <div id="plan" data-assistant-scroll="Plan" style={{ overflowY: 'auto' }} ref={el => measure(el, 900)} />
      <div id="review" data-assistant-scroll="Review" style={{ overflowY: 'auto' }} ref={el => measure(el, 310)} />
    </main>
  );
}

// One reply, or a reply per turn when a turn takes two calls (a screenshot).
// `status` defaults to already-warm, so the brain-readiness poll this file is
// not testing settles in one call and stays out of every other test's way.
function renderApp(
  reply: object | object[],
  page?: ReactNode,
  at = '/projects/7/board',
  status: AssistantBrainStatus = { talk: 'ready', query: 'ready', ready: true },
) {
  const queue = Array.isArray(reply) ? [...reply] : null;
  const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
    const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
    if (url === '/api/assistant/session') return json({ session: null, turns: [] });
    if (url === '/api/assistant/say') return json(queue ? (queue.shift() ?? {}) : reply);
    if (url === '/api/assistant/end') return json({ ok: true });
    if (url === '/api/assistant/prewarm') return json({ ok: true });
    if (url === '/api/computer/stop') return json({ ok: true, jobs: 0 });
    if (url.startsWith('/api/assistant/status')) return json(status);
    if (url.startsWith('/api/assistant/vocabulary')) return json({ words: [] });
    throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[at]}>
        <AssistantProvider>
          {page}
          <Routes>
            <Route path="*" element={<Where />} />
          </Routes>
        </AssistantProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('assistant', () => {
  it('opens with Ctrl+K, sends what was typed with the page context, shows the actions, and follows the navigation', async () => {
    const user = userEvent.setup();
    const fetchMock = renderApp({
      session_id: 1,
      turn_id: 5,
      say: 'Created it and opened it.',
      done: false,
      cost_usd: 0,
      actions: [{ type: 'create_task', ok: true, label: 'Created #31 Fix login redirect', task_id: 31, project_id: 7 }],
      ui: [{ type: 'open_task', project_id: 7, task_id: 31, path: '/projects/7/board?task=31' }],
    });
    expect(screen.getByRole('button', { name: 'Open Friday assistant' })).toBeInTheDocument();
    await user.keyboard('{Control>}k{/Control}');
    const box = await screen.findByPlaceholderText('Type what you want done');
    await user.type(box, 'make a task for the login redirect{Enter}');

    expect(await screen.findByText('Created it and opened it.')).toBeInTheDocument();
    expect(screen.getByText('Created #31 Fix login redirect')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/projects/7/board?task=31');

    const call = fetchMock.mock.calls.find(([url]: any) => url === '/api/assistant/say')!;
    expect(JSON.parse(call[1].body)).toEqual({
      text: 'make a task for the login redirect',
      // In a browser tab there is no screen to look at, and Friday is told so.
      // No New Task dialog open, so there is no ticket being drafted to report.
      context: {
        path: '/projects/7/board',
        project_id: 7,
        task_id: null,
        whiteboard_id: null,
        can_see_screen: false,
        clickables: [],
        scrollables: [],
        draft: null,
      },
      screen: null,
    });
  });

  // Task #51: the whiteboard open on the Plan page goes with the turn, so
  // "delete this whiteboard" needs no id, and the page it left goes back to the list.
  it('reports the whiteboard open on the Plan page and follows the navigation off the one it deleted', async () => {
    const user = userEvent.setup();
    const fetchMock = renderApp(
      {
        session_id: 1,
        turn_id: 6,
        say: 'Deleted it.',
        done: false,
        cost_usd: 0,
        actions: [
          { type: 'delete_whiteboard', ok: true, label: 'Deleted the whiteboard "Billing rewrite"', project_id: 7 },
        ],
        ui: [{ type: 'navigate', path: '/projects/7/plan' }],
      },
      undefined,
      '/projects/7/plan?session=4',
    );
    await user.keyboard('{Control>}k{/Control}');
    await user.type(
      await screen.findByPlaceholderText('Type what you want done'),
      'yes, delete this whiteboard{Enter}',
    );

    expect(await screen.findByText('Deleted it.')).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(([url]: any) => url === '/api/assistant/say')!;
    expect(JSON.parse(call[1].body).context.whiteboard_id).toBe(4);
    // Back to the list, not still on the session that no longer exists.
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/projects\/7\/plan$/);
  });

  it('does not mistake the chat thread in ?session= for a whiteboard', async () => {
    const user = userEvent.setup();
    const fetchMock = renderApp(
      {
        session_id: 1,
        turn_id: 7,
        say: 'Two are in review.',
        actions: [],
        ui: [],
        done: false,
        cost_usd: 0,
      },
      undefined,
      '/projects/7/chat?session=4',
    );
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByPlaceholderText('Type what you want done'), 'what is in review{Enter}');

    expect(await screen.findByText('Two are in review.')).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(([url]: any) => url === '/api/assistant/say')!;
    expect(JSON.parse(call[1].body).context.whiteboard_id).toBe(null);
  });

  // Task #44 (B): only the desktop shell can see the screen, so Friday asks and
  // the same thing goes out again with the screenshot attached.
  it('takes a screenshot when Friday asks to look, and says the same thing again with it', async () => {
    const user = userEvent.setup();
    const captureScreen = vi.fn(async () => ({ data: 'aGVsbG8=', media_type: 'image/jpeg' }));
    vi.stubGlobal('friday', { captureScreen });
    const fetchMock = renderApp([
      { session_id: 1, turn_id: 0, say: '', actions: [], ui: [], done: false, cost_usd: 0, needs_screen: true },
      {
        session_id: 1,
        turn_id: 9,
        say: 'You are on the board with two tickets in review.',
        actions: [],
        ui: [],
        done: false,
        cost_usd: 0,
      },
    ]);
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByPlaceholderText('Type what you want done'), 'what am I looking at{Enter}');

    expect(await screen.findByText('You are on the board with two tickets in review.')).toBeInTheDocument();
    expect(captureScreen).toHaveBeenCalledTimes(1);
    const calls = fetchMock.mock.calls.filter(([url]: any) => url === '/api/assistant/say');
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[0][1].body).screen).toBe(null);
    const second = JSON.parse(calls[1][1].body);
    expect(second.text).toBe('what am I looking at');
    expect(second.screen).toEqual({ data: 'aGVsbG8=', media_type: 'image/jpeg' });
    expect(second.context.can_see_screen).toBe(true);
    // Nothing was said on the pass that only asked for the picture.
    expect(screen.queryAllByText('what am I looking at')).toHaveLength(1);
  });

  // Task #43: the screen itself is the action list. What the page can do, Friday
  // can do, without an entry per element anywhere.
  it('sends what is pressable on the screen and presses what came back, opening a menu on the way', async () => {
    const user = userEvent.setup();
    const fetchMock = renderApp(
      {
        session_id: 1,
        turn_id: 8,
        say: 'Duplicated it.',
        done: false,
        cost_usd: 0,
        actions: [{ type: 'click', ok: true, label: 'Clicked "Duplicate task"' }],
        ui: [
          { type: 'click', label: 'Task actions' },
          { type: 'click', label: 'Duplicate task' },
        ],
      },
      <Page />,
    );
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByPlaceholderText('Type what you want done'), 'duplicate this task{Enter}');

    const call = fetchMock.mock.calls.find(([url]: any) => url === '/api/assistant/say')!;
    // The page's buttons, and only those: not Friday's own panel, not the
    // destructive one, not the one that opted out, not the disabled one.
    expect(JSON.parse(call[1].body).context.clickables).toEqual(['Task actions']);

    // The menu item does not exist until the first click opens the menu.
    expect(await screen.findByText('duplicated')).toBeInTheDocument();
  });

  // Step 6.3: a click that follows a navigate in the same turn is aimed at a
  // screen the browser has not read clickables from yet, so the server sends
  // it deferred instead of refusing it. The browser waits for it to actually
  // appear - longer than an ordinary click, since a whole page is loading
  // rather than a menu opening - and presses it once it does.
  it(
    'waits for a deferred click aimed at a page that is still loading after the navigation',
    { timeout: 10_000 },
    async () => {
      const user = userEvent.setup();
      renderApp(
        {
          session_id: 1,
          turn_id: 10,
          say: 'Opening tasks and pressing Generate with AI.',
          done: false,
          cost_usd: 0,
          actions: [{ type: 'click', ok: true, label: 'Will press "Generate with AI" after opening the page' }],
          ui: [
            { type: 'navigate', path: '/projects/7/tasks' },
            { type: 'click', label: 'Generate with AI', deferred: true },
          ],
        },
        <DeferredPage />,
      );
      await user.keyboard('{Control>}k{/Control}');
      await user.type(
        await screen.findByPlaceholderText('Type what you want done'),
        'open tasks and generate with AI{Enter}',
      );

      await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/projects/7/tasks'));
      // Not there yet - this is exactly what the longer wait is for.
      expect(screen.getByText('Loading tasks…')).toBeInTheDocument();

      expect(await screen.findByText('generating', {}, { timeout: 4000 })).toBeInTheDocument();
    },
  );

  // Task #52: the board is three columns that scroll on their own, so scrolling
  // is a region named off the screen, dispatched exactly like a click.
  it('sends the regions that scroll and moves the one that came back', async () => {
    const user = userEvent.setup();
    const fetchMock = renderApp(
      {
        session_id: 1,
        turn_id: 13,
        say: 'Scrolled down.',
        done: false,
        cost_usd: 0,
        actions: [{ type: 'scroll', ok: true, label: 'Scrolled down in "Plan"' }],
        ui: [{ type: 'scroll', label: 'Plan', direction: 'down', amount: 'page' }],
      },
      <Columns />,
    );
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByPlaceholderText('Type what you want done'), 'scroll down{Enter}');

    const call = fetchMock.mock.calls.find(([url]: any) => url === '/api/assistant/say')!;
    // The overflowing column, and not the one with room to spare.
    expect(JSON.parse(call[1].body).context.scrollables).toEqual(['Plan']);
    await waitFor(() => expect(document.getElementById('plan')!.scrollTop).toBe(270));
  });

  it('says so when the thing it was told to press is not there', async () => {
    const user = userEvent.setup();
    renderApp(
      {
        session_id: 1,
        turn_id: 9,
        say: 'Pressed it.',
        done: false,
        cost_usd: 0,
        actions: [{ type: 'click', ok: true, label: 'Clicked "Publish"' }],
        ui: [{ type: 'click', label: 'Publish' }],
      },
      <Page />,
    );
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByPlaceholderText('Type what you want done'), 'publish it{Enter}');
    expect(
      await screen.findByText('I could not find "Publish" on this screen.', {}, { timeout: 4000 }),
    ).toBeInTheDocument();
  });

  // Task #72: `done` is Friday ending the conversation, not the app. Opening the
  // panel again has to be a fresh conversation - the previous turn must not leave
  // the send path latched shut.
  it('still sends what is typed after Friday ended the previous conversation', async () => {
    const user = userEvent.setup();
    const fetchMock = renderApp([
      { session_id: 1, turn_id: 6, say: 'Nothing is waiting. Bye!', done: true, cost_usd: 0, actions: [], ui: [] },
      { session_id: 1, turn_id: 7, say: 'Two are in review.', done: false, cost_usd: 0, actions: [], ui: [] },
    ]);
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByPlaceholderText('Type what you want done'), "what's waiting on me{Enter}");
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByPlaceholderText('Type what you want done'), "what's in review{Enter}");

    expect(await screen.findByText('Two are in review.')).toBeInTheDocument();
    const said = fetchMock.mock.calls
      .filter(([url]: any) => url === '/api/assistant/say')
      .map(([, o]: any) => JSON.parse(o.body).text);
    expect(said).toEqual(["what's waiting on me", "what's in review"]);
  });

  it('shows a failed action as a failure, and closes on done', async () => {
    const user = userEvent.setup();
    renderApp({
      session_id: 1,
      turn_id: 6,
      say: 'Could not do that. Bye!',
      done: true,
      cost_usd: 0,
      actions: [{ type: 'update_task', ok: false, label: 'update_task failed', detail: 'has an active run' }],
      ui: [],
    });
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByPlaceholderText('Type what you want done'), 'move it{Enter}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Open Friday assistant' })).toBeInTheDocument();
  });

  // Task #46: a ticket still being drafted lives in the dialog holding it, so the
  // turn carries which one is open and the reply presses that dialog's own buttons.
  it('reports the ticket being drafted and closes it when told to discard it', async () => {
    const user = userEvent.setup();
    const close = vi.fn();
    const create = vi.fn();
    const unregister = registerDraftDialog({ draftId: 12, close, create });
    const fetchMock = renderApp({
      session_id: 1,
      turn_id: 11,
      say: 'Thrown away.',
      done: false,
      cost_usd: 0,
      actions: [
        { type: 'discard_draft', ok: true, label: 'Discarded "Add dark mode"; nothing was saved', project_id: 7 },
      ],
      ui: [{ type: 'close_draft', draft_id: 12 }],
    });
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByPlaceholderText('Type what you want done'), 'discard this ticket{Enter}');

    expect(await screen.findByText('Thrown away.')).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(([url]: any) => url === '/api/assistant/say')!;
    expect(JSON.parse(call[1].body).context.draft).toEqual({ id: 12 });
    expect(close).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    unregister();
  });

  it("presses the open dialog's Create when told to confirm the draft", async () => {
    const user = userEvent.setup();
    const close = vi.fn();
    const create = vi.fn();
    const unregister = registerDraftDialog({ draftId: 12, close, create });
    renderApp({
      session_id: 1,
      turn_id: 12,
      say: 'Creating it.',
      done: false,
      cost_usd: 0,
      actions: [
        { type: 'confirm_draft', ok: true, label: 'Creating "Add dark mode" from the open form', project_id: 7 },
      ],
      ui: [{ type: 'confirm_draft', draft_id: 12 }],
    });
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByPlaceholderText('Type what you want done'), 'create it{Enter}');

    expect(await screen.findByText('Creating it.')).toBeInTheDocument();
    expect(create).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    unregister();
  });

  it('sends a suggestion with one click and closes with Escape', async () => {
    const user = userEvent.setup();
    const fetchMock = renderApp({
      session_id: 1,
      turn_id: 7,
      say: 'Nothing is waiting on you.',
      done: false,
      cost_usd: 0,
      actions: [],
      ui: [],
    });
    await user.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await user.click(await screen.findByRole('button', { name: "What's waiting on me?" }));
    expect(await screen.findByText('Nothing is waiting on you.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]: any) => url === '/api/assistant/say')).toBe(true);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});

// The server's warm CLI process takes 10 to 15 s cold, which used to just look
// broken since nothing on screen said Friday was getting ready. These pin what
// the typed path (the one this file otherwise tests) does with the brain's
// status - the voice HUD and the closed pill get the fuller coverage in
// AssistantLocalVoice.test.tsx, where a desktop stub is already in place.
describe('the brain waking up', () => {
  const warmingStatus: AssistantBrainStatus = { talk: 'warming', query: 'ready', ready: false };

  // In a browser tab (no desktop, no wake word) the only thing that ever
  // prewarms the brain is opening the panel, so that is also the only thing
  // that starts this poll - closing the panel again is what makes the pill
  // the only place left to show a brain that is still cold.
  it('shows the waking-up pill once the panel that woke the brain is closed again', async () => {
    const user = userEvent.setup();
    renderApp({}, undefined, '/projects/7/board', { talk: 'cold', query: 'ready', ready: false });

    await user.keyboard('{Control>}k{/Control}');
    await screen.findByRole('dialog');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    expect(
      await screen.findByText(/Friday is waking up|Loading the brain|Almost ready/, {}, { timeout: 3000 }),
    ).toBeInTheDocument();
  });

  it("shows the waking-up text on the typed panel's header and placeholder while warming", async () => {
    const user = userEvent.setup();
    renderApp({}, undefined, '/projects/7/board', warmingStatus);

    await user.keyboard('{Control>}k{/Control}');
    expect(await screen.findByPlaceholderText('Friday is waking up...')).toBeInTheDocument();
    expect(
      await screen.findByText(/Friday is waking up|Loading the brain|Almost ready/, {}, { timeout: 3000 }),
    ).toBeInTheDocument();
  });

  it('explains the wait with its own thinking line, not "Thinking", when sent before the brain has caught up', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>(res => {
      release = res;
    });
    const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
      const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
      if (url === '/api/assistant/session') return json({ session: null, turns: [] });
      if (url === '/api/assistant/prewarm') return json({ ok: true });
      if (url.startsWith('/api/assistant/status')) return json(warmingStatus);
      if (url.startsWith('/api/assistant/vocabulary')) return json({ words: [] });
      if (url === '/api/assistant/say') {
        await held;
        return json({
          session_id: 1,
          turn_id: 1,
          say: 'Two are in review.',
          actions: [],
          ui: [],
          done: false,
          cost_usd: 0,
        });
      }
      throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/projects/7/board']}>
          <AssistantProvider>
            <div />
          </AssistantProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const user = userEvent.setup();
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByPlaceholderText('Friday is waking up...'), "what's in review{Enter}");

    // Both the header line and the busy line in the message list say it - that
    // is the point, neither one is left saying the ordinary "Thinking".
    await waitFor(
      () => expect(screen.getAllByText('Friday is still waking up, one moment').length).toBeGreaterThan(0),
      { timeout: 4000 },
    );
    expect(screen.queryByText('Thinking')).not.toBeInTheDocument();

    release();
    await waitFor(() => expect(screen.queryByText('Friday is still waking up, one moment')).not.toBeInTheDocument());
    expect(await screen.findByText('Two are in review.')).toBeInTheDocument();
  });
});

describe('the stop from the desktop shell', () => {
  it('posts /api/computer/stop when the shell sends a stop message', async () => {
    let emit: (msg: { action: string }) => void = () => {};
    vi.stubGlobal('friday', {
      desktop: true as const,
      platform: 'win32',
      version: vi.fn(() => Promise.resolve('1.0.0')),
      getPrefs: vi.fn(() => Promise.resolve({ wakeWord: false, openAtLogin: false, closeToTray: true })),
      setPrefs: vi.fn(),
      show: vi.fn(() => Promise.resolve()),
      checkForUpdates: vi.fn(() => Promise.resolve()),
      installUpdate: vi.fn(() => Promise.resolve()),
      onUpdate: vi.fn(() => () => {}),
      onAssistant: vi.fn((cb: (msg: { action: string }) => void) => {
        emit = cb;
        return () => {};
      }),
      onPrefs: vi.fn(() => () => {}),
    });
    const fetchMock = renderApp({});
    await waitFor(() => expect(window.friday!.onAssistant).toHaveBeenCalled());
    act(() => emit({ action: 'stop' }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]: any) => url === '/api/computer/stop');
      expect(call).toBeTruthy();
      expect(call![1].method).toBe('POST');
    });
  });
});
