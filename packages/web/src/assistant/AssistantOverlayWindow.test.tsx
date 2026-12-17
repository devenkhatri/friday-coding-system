import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AssistantProvider } from './AssistantProvider';
import { AssistantOverlay } from './AssistantOverlay';
import { DEFAULT_WAKE_PHRASE, setWakePhrase, wakePhrase } from './wakePhrase';
import type { OverlayCommand, OverlaySnapshot } from './overlayBridge';
import type { DesktopPrefs } from './desktop';

// The two windows the desktop assistant lives in, and the mirror between them: the
// main window keeps the ear and the conversation and publishes what to draw, the
// floating window draws it and posts every press back.

const PREFS: DesktopPrefs = {
  wakeWord: false, // there is no microphone in jsdom, and the engine is not what is under test
  wakeWordPhrase: DEFAULT_WAKE_PHRASE,
  hotkey: 'CommandOrControl+Shift+Space',
  pushToTalk: true,
  overlay: true,
  openAtLogin: false,
  closeToTray: true,
};

// The shell, with the relay wired straight through so a snapshot published by one
// window arrives in the other exactly as Electron would deliver it.
// What the tray and the global shortcut send, so a test can open the widget the
// way they do rather than through a mic jsdom does not have.
let onAssistantSignal: ((msg: { action: string }) => void) | null = null;
const pressShortcut = (action: string) => {
  if (!onAssistantSignal) throw new Error('the assistant never subscribed to the shell');
  act(() => onAssistantSignal!({ action }));
};

function stubDesktop(prefs: Partial<DesktopPrefs> = {}) {
  onAssistantSignal = null;
  const published: OverlaySnapshot[] = [];
  const commands: OverlayCommand[] = [];
  const interactive: boolean[] = [];
  const focused: boolean[] = [];
  let onState: ((s: OverlaySnapshot) => void) | null = null;
  let onCommand: ((c: OverlayCommand) => void) | null = null;
  const bridge = {
    desktop: true as const,
    platform: 'win32',
    overlay: false,
    version: vi.fn(() => Promise.resolve('1.0.0')),
    getPrefs: vi.fn(() => Promise.resolve({ ...PREFS, ...prefs })),
    setPrefs: vi.fn((patch: Partial<DesktopPrefs>) => Promise.resolve({ ...PREFS, ...prefs, ...patch })),
    show: vi.fn(() => Promise.resolve()),
    checkForUpdates: vi.fn(() => Promise.resolve()),
    installUpdate: vi.fn(() => Promise.resolve()),
    publishOverlayState: vi.fn((s: OverlaySnapshot) => {
      published.push(s);
      onState?.(s);
    }),
    onOverlayState: vi.fn((cb: (s: OverlaySnapshot) => void) => {
      onState = cb;
      return () => {
        onState = null;
      };
    }),
    sendOverlayCommand: vi.fn((c: OverlayCommand) => {
      commands.push(c);
      onCommand?.(c);
    }),
    onOverlayCommand: vi.fn((cb: (c: OverlayCommand) => void) => {
      onCommand = cb;
      return () => {
        onCommand = null;
      };
    }),
    setOverlayInteractive: vi.fn((on: boolean) => interactive.push(on)),
    setOverlayFocused: vi.fn((on: boolean) => focused.push(on)),
    ready: vi.fn(),
    onUpdate: vi.fn(() => () => {}),
    onAssistant: vi.fn((cb: (msg: { action: string }) => void) => {
      onAssistantSignal = cb;
      return () => {
        onAssistantSignal = null;
      };
    }),
    onPrefs: vi.fn(() => () => {}),
  };
  vi.stubGlobal('friday', bridge);
  return { bridge, published, commands, interactive, focused };
}

function Where() {
  const loc = useLocation();
  const [pressed, setPressed] = useState(false);
  return (
    <div data-testid="where">
      {loc.pathname}
      {loc.search}
      <button onClick={() => setPressed(true)}>Retry</button>
      {pressed && <span>retried</span>}
    </div>
  );
}

const reply = (over: object = {}) => ({
  session_id: 1,
  turn_id: 5,
  say: 'Two are in review.',
  done: false,
  cost_usd: 0,
  actions: [],
  ui: [],
  ...over,
});

// Both windows at once, the way the desktop app runs them: the provider (the main
// window) and the overlay host (the floating one, with no router of its own).
function renderBothWindows(answer: object = reply()) {
  const fetchMock = vi.fn(async (url: string) => {
    const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
    if (url === '/api/assistant/session') return json({ session: null, turns: [] });
    if (url === '/api/assistant/say') return json(answer);
    if (url === '/api/assistant/end' || url === '/api/assistant/prewarm') return json({ ok: true });
    if (url.startsWith('/api/assistant/status')) return json({ talk: 'ready', query: 'ready', ready: true });
    if (url.startsWith('/api/assistant/vocabulary')) return json({ words: [] });
    throw new Error(`unhandled fetch: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/projects/7/board']}>
        <AssistantProvider>
          <Routes>
            <Route path="*" element={<Where />} />
          </Routes>
        </AssistantProvider>
      </MemoryRouter>
      <AssistantOverlay />
    </QueryClientProvider>,
  );
  return fetchMock;
}

const orb = () => screen.findByRole('button', { name: 'Open Friday assistant' });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setWakePhrase(DEFAULT_WAKE_PHRASE);
});

describe('the floating overlay', () => {
  it('draws the widget once, in the overlay rather than in the app', async () => {
    const { published } = stubDesktop();
    renderBothWindows();
    // The orb appears as soon as the first snapshot crosses, and there is exactly
    // one: the provider stops drawing its own panel when the overlay has it.
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Open Friday assistant' })).toHaveLength(1));
    expect(published.length).toBeGreaterThan(0);
    expect(published.at(-1)?.desktop).toBe(true);
  });

  it('hands the widget back to the app, and stops publishing, when the overlay is turned off', async () => {
    const user = userEvent.setup();
    const { bridge, published, commands } = stubDesktop({ overlay: false });
    renderBothWindows();
    await waitFor(() => expect(bridge.getPrefs).toHaveBeenCalled());
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Open Friday assistant' })).toHaveLength(1));

    // Nothing more crosses once the shell has said the overlay is off, so the one
    // orb on screen is the provider's own - a press on it is a direct call, not a
    // relayed command.
    const crossed = published.length;
    await user.click(await orb());
    expect(await screen.findByPlaceholderText('Type what you want done')).toBeInTheDocument();
    expect(published).toHaveLength(crossed);
    expect(commands).toEqual([]);
  });

  it('carries a turn from a press in the overlay to the answer drawn in it', async () => {
    const user = userEvent.setup();
    const { commands } = stubDesktop();
    const fetchMock = renderBothWindows();

    await user.click(await orb());
    expect(commands).toEqual([{ fn: 'openPanel', args: [{ voice: false }] }]);

    await user.type(await screen.findByPlaceholderText('Type what you want done'), "what's in review{Enter}");

    expect(commands).toContainEqual({ fn: 'send', args: ["what's in review"] });
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/assistant/say')).toBe(true);
    // The overlay holds no conversation of its own: the answer reaches it as the
    // next snapshot of the main window's.
    expect(await screen.findByText('Two are in review.')).toBeInTheDocument();
  });

  it('lets the main window do the moving when a chip in the overlay is opened, and brings it forward', async () => {
    const user = userEvent.setup();
    const { bridge, commands } = stubDesktop();
    renderBothWindows(
      reply({
        say: 'Created it.',
        actions: [{ type: 'create_task', ok: true, label: 'Created #31', task_id: 31, project_id: 7 }],
      }),
    );

    await user.click(await orb());
    await user.type(await screen.findByPlaceholderText('Type what you want done'), 'make a task{Enter}');
    bridge.show.mockClear();
    await user.click(await screen.findByText('Created #31'));

    expect(commands).toContainEqual({ fn: 'navigate', args: ['/projects/7/board?task=31'] });
    expect(screen.getByTestId('where')).toHaveTextContent('/projects/7/board?task=31');
    // A page opened behind a window the person cannot see is not opened at all.
    expect(bridge.show).toHaveBeenCalled();
  });

  // The overlay exists so that being asked a question does not disturb what the
  // person was doing. Friday acting on the app is the opposite: a page opened or a
  // button pressed behind a window they cannot see is work done in secret, and
  // Friday would say "opened it" over a screen that never changed.
  it('brings the workspace forward before it opens a page in it', async () => {
    const user = userEvent.setup();
    const { bridge } = stubDesktop();
    renderBothWindows(
      reply({
        say: 'Opened it.',
        ui: [{ type: 'open_task', project_id: 7, task_id: 31, path: '/projects/7/board?task=31' }],
      }),
    );

    await user.click(await orb());
    bridge.show.mockClear();
    await user.type(await screen.findByPlaceholderText('Type what you want done'), 'open the login task{Enter}');

    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/projects/7/board?task=31'));
    expect(bridge.show).toHaveBeenCalled();
  });

  it('brings it forward before it presses something in it', async () => {
    const user = userEvent.setup();
    const { bridge } = stubDesktop();
    renderBothWindows(reply({ say: 'Pressed it.', ui: [{ type: 'click', label: 'Retry' }] }));

    await user.click(await orb());
    bridge.show.mockClear();
    await user.type(await screen.findByPlaceholderText('Type what you want done'), 'press retry{Enter}');

    // Raised before the press, not after it: a click waits for its element, and a
    // minimised window is a poor place to wait for anything to appear.
    await waitFor(() => expect(bridge.show).toHaveBeenCalled());
    expect(await screen.findByText('retried')).toBeInTheDocument();
  });

  it('leaves the workspace where it is for an answer that only speaks', async () => {
    const user = userEvent.setup();
    const { bridge } = stubDesktop();
    renderBothWindows();

    await user.click(await orb());
    bridge.show.mockClear();
    await user.type(await screen.findByPlaceholderText('Type what you want done'), "what's in review{Enter}");

    expect(await screen.findByText('Two are in review.')).toBeInTheDocument();
    expect(bridge.show).not.toHaveBeenCalled();
  });

  // The window appears without taking focus, which is right for an orb and wrong
  // for a text box: AssistantPanel focuses its input, and a window with no keyboard
  // would send what is typed nowhere.
  it('takes the keyboard while the typed panel is open and hands it back after', async () => {
    const user = userEvent.setup();
    const { focused } = stubDesktop();
    renderBothWindows();

    await user.click(await orb());
    await screen.findByPlaceholderText('Type what you want done');
    expect(focused).toEqual([true]);

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByPlaceholderText('Type what you want done')).not.toBeInTheDocument());
    expect(focused).toEqual([true, false]);
  });

  it('gives the keyboard back to a conversation being typed after raising the workspace', async () => {
    const user = userEvent.setup();
    const { bridge, focused } = stubDesktop();
    renderBothWindows(
      reply({
        say: 'Opened it.',
        ui: [{ type: 'open_task', project_id: 7, task_id: 31, path: '/projects/7/board?task=31' }],
      }),
    );

    await user.click(await orb());
    const box = await screen.findByPlaceholderText('Type what you want done');
    expect(focused).toEqual([true]);

    await user.type(box, 'open the login task{Enter}');

    await waitFor(() => expect(bridge.show).toHaveBeenCalled());
    await waitFor(() => expect(focused).toEqual([true, true]));
  });

  it('leaves the keyboard alone for the voice HUD', async () => {
    const { focused } = stubDesktop();
    renderBothWindows();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open Friday assistant' })).toBeInTheDocument());

    // The voice HUD, the way the wake word and the hotkey open it: talking must
    // never pull the caret out of whatever the person was writing.
    pressShortcut('listen');

    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Friday voice assistant' })).toBeInTheDocument());
    expect(focused).toEqual([]);
  });

  it('answers Esc itself, since the keyboard is the overlay’s while it is typed into', async () => {
    const user = userEvent.setup();
    const { commands } = stubDesktop();
    renderBothWindows();

    await user.click(await orb());
    await screen.findByPlaceholderText('Type what you want done');
    await user.keyboard('{Escape}');

    expect(commands).toContainEqual({ fn: 'closePanel', args: [] });
    await waitFor(() => expect(screen.queryByPlaceholderText('Type what you want done')).not.toBeInTheDocument());
  });

  it('takes the mouse only while the pointer is over the widget', async () => {
    const user = userEvent.setup();
    const { interactive } = stubDesktop();
    renderBothWindows();
    await user.hover(await orb());
    expect(interactive.at(-1)).toBe(true);

    await user.hover(screen.getByTestId('where'));
    expect(interactive.at(-1)).toBe(false);
  });

  // A dropdown's listbox is drawn through a portal onto document.body, so it is
  // nowhere inside the panel's own tree. Handing the mouse back the instant one
  // opened made every select in the floating panel - the voice model, the
  // microphone, the voice engine and the voice - impossible to use: the click on an
  // option went to whatever app was behind the overlay.
  it('keeps the mouse while a dropdown in the widget is open, and lets it be used', async () => {
    const user = userEvent.setup();
    const { interactive, commands } = stubDesktop();
    renderBothWindows();
    await user.click(await orb());

    const model = await screen.findByRole('combobox', { name: 'Voice model' });
    await user.hover(model);
    expect(interactive.at(-1)).toBe(true);
    const handovers = interactive.length;

    await user.click(model);
    const option = await screen.findByRole('option', { name: /English, fast/ });
    await user.hover(option);

    // Not once handed back between opening the dropdown and reaching an option.
    expect(interactive.slice(handovers)).not.toContain(false);
    expect(interactive.at(-1)).toBe(true);

    // And the option really does reach the main window, which owns the preference.
    await user.click(option);
    await waitFor(() => expect(commands).toContainEqual({ fn: 'setModel', args: ['tiny.en'] }));
  });

  // Radix also puts pointer-events: none on the body while a dropdown is open, so
  // in a real browser the pointer over the panel itself hit-tests to <html> - which
  // jsdom, having no layout, will never produce on its own.
  it('keeps the mouse over its own panel while a dropdown has made the body untouchable', async () => {
    const user = userEvent.setup();
    const { interactive } = stubDesktop();
    renderBothWindows();
    await user.click(await orb());
    await user.click(await screen.findByRole('combobox', { name: 'Voice model' }));
    await screen.findByRole('option', { name: /English, fast/ });

    await user.hover(document.documentElement);

    expect(interactive.at(-1)).toBe(true);
  });

  // Moving inside the widget must not hand the mouse back and take it again: each
  // toggle is a native call, and for the moment the window is ignoring the mouse a
  // click meant for the panel falls through to the app behind it.
  it('keeps the mouse while the pointer moves between parts of the widget', async () => {
    const user = userEvent.setup();
    const { interactive } = stubDesktop();
    renderBothWindows();
    await user.click(await orb());
    const box = await screen.findByPlaceholderText('Type what you want done');
    const sendIt = screen.getByTitle('Send (Enter)');

    await user.hover(box);
    expect(interactive.at(-1)).toBe(true);
    const handovers = interactive.length;

    await user.hover(sendIt);
    await user.hover(box);

    expect(interactive).toHaveLength(handovers);
    expect(interactive.at(-1)).toBe(true);
  });

  // The shell holds a press in the widget, or the hotkey that rebuilt this window,
  // until the page says it is listening - a message on a channel nothing has
  // subscribed to yet is dropped without a sound. So the signal has to come after
  // every subscription, which is an ordering a future edit could silently break.
  it('tells the shell it is listening only once every handler is attached', async () => {
    const { bridge } = stubDesktop();
    renderBothWindows();

    await waitFor(() => expect(bridge.ready).toHaveBeenCalled());
    const readyAt = bridge.ready.mock.invocationCallOrder[0];
    expect(bridge.onAssistant.mock.invocationCallOrder[0]).toBeLessThan(readyAt);
    expect(bridge.onOverlayCommand.mock.invocationCallOrder[0]).toBeLessThan(readyAt);
  });

  it('teaches the matcher the wake word the shell has saved', async () => {
    stubDesktop({ wakeWordPhrase: 'Okay Computer' });
    renderBothWindows();
    await waitFor(() => expect(wakePhrase()).toBe('Okay Computer'));
  });

  // The widget must not name a phrase that no longer wakes it. The overlay window
  // has no provider in it, so this label can only have come from the preferences
  // its snapshot carried across - which is the whole point of checking it here.
  it('names the configured wake word in the overlay, not the one it shipped with', async () => {
    const user = userEvent.setup();
    stubDesktop({ wakeWordPhrase: 'Okay Computer', wakeWord: true });
    renderBothWindows();

    await user.click(await orb());

    expect(await screen.findByLabelText(/Okay Computer/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Hey Friday/)).not.toBeInTheDocument();
  });
});
