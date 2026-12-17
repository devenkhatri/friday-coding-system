import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AssistantProvider } from './AssistantProvider';
import { SILENCE_MS } from './conversation';
import type { DesktopAssistantMessage, DesktopPrefs } from './desktop';
import type { LocalListenerCallbacks, LocalStatus, Mode } from './localSpeech';
import type { AssistantBrainStatus, SseMessage } from '../api';
import { emitLive } from '../live';

// The offline engine's path through the provider: the same turn-taking adapter
// as AssistantVoice.test.tsx, but with the desktop's actual ears - LocalListener
// from localSpeech.ts - instead of Chrome's Web Speech. Nothing in jsdom can run
// Whisper or the real voice detector, so LocalListener is replaced with a
// scripted stand-in that fires the same callbacks in the same order the real
// one does (see transcribeSegment() and partial() in localSpeech.ts); matchWake
// and applyVocabulary stay real, since the conversation and the fake engine both
// call them and the wake-word tests are only meaningful against the real match.

const localMock = vi.hoisted(() => {
  class FakeLocalListener {
    static instances: FakeLocalListener[] = [];
    cb: LocalListenerCallbacks;
    currentMode: Mode = 'off';
    setModeCalls: Mode[] = [];
    speakingCalls: boolean[] = [];
    destroyed = false;

    constructor(cb: LocalListenerCallbacks) {
      this.cb = cb;
      FakeLocalListener.instances.push(this);
    }

    setMode(mode: Mode): Promise<void> {
      this.currentMode = mode;
      this.setModeCalls.push(mode);
      this.cb.onMode(mode);
      return Promise.resolve();
    }

    // The half-duplex safety net (step 2.2): the provider forwards this from
    // the conversation's speak start/end effects.
    setSpeaking(on: boolean): void {
      this.speakingCalls.push(on);
    }

    // Step 5.2: the provider calls this once the conversation a wake hit
    // opened actually sends its first request - see confirmWake in
    // conversation.ts and AssistantProvider.tsx's effects.confirmWake.
    confirmWakeCalls = 0;
    confirmPendingWakeSpelling(): void {
      this.confirmWakeCalls++;
    }

    asHandle() {
      return {
        stop: () => {
          void this.setMode('off');
          this.cb.onEnd();
        },
      };
    }

    destroy(): Promise<void> {
      this.destroyed = true;
      this.currentMode = 'off';
      this.cb.onMode('off');
      this.cb.onLevel(0, 0);
      return Promise.resolve();
    }

    // ---- test helpers: one whole utterance, the way transcribeSegment() delivers
    // it (interim clears just before the final), or a raw callback for tests that
    // need to isolate a single moment (barge-in, an echo, a mid-utterance error).
    hear(text: string): void {
      this.cb.onInterim('…');
      this.cb.onInterim(text.split(' ').slice(0, 2).join(' '));
      this.cb.onInterim('');
      this.cb.onFinal(text);
    }
    wake(rest: string): void {
      this.cb.onWake(rest);
    }
    status(s: LocalStatus): void {
      this.cb.onStatus(s);
    }
    level(level: number, speech: number): void {
      this.cb.onLevel(level, speech);
    }
    // What wake mode's partial or final pass reported, the way transcribeSegment()
    // and partial() in localSpeech.ts call onHeard - with whether it matched.
    heard(text: string, wake: boolean): void {
      this.cb.onHeard(text, wake);
    }
  }
  return { FakeLocalListener };
});

// Step 5.3's tone is a real AudioContext under the hood (see standbyTone() in
// turns.ts), which jsdom does not have; the rest of turns.ts stays real, since
// conversation.ts also imports from here and its own tests already pin the
// classifying behaviour.
const standbyToneMock = vi.hoisted(() => vi.fn());
vi.mock('./turns', async () => {
  const actual = await vi.importActual<typeof import('./turns')>('./turns');
  return { ...actual, standbyTone: standbyToneMock };
});

// Step 6.2: who is signed in decides whether a finished run is this person's
// news or somebody else's. The provider reads it from App.tsx's user context,
// which is not rendered here - and pulling the whole app in for one number
// would be absurd - so the hook itself stands in for it.
vi.mock('../App', () => ({ useUser: () => ({ id: 7, email: 'ada@example.com', name: 'Ada', role: 'owner' }) }));

vi.mock('./localSpeech', async () => {
  const actual = await vi.importActual<typeof import('./localSpeech')>('./localSpeech');
  return {
    ...actual,
    LocalListener: localMock.FakeLocalListener,
    localSpeechSupported: () => true,
    listMicrophones: vi.fn(() =>
      Promise.resolve([
        { id: 'mic1', label: 'Mic 1' },
        { id: 'mic2', label: 'Mic 2' },
      ]),
    ),
    getPreferredDevice: () => '',
    setPreferredDevice: vi.fn(),
    getVoiceModel: () => 'auto',
    setVoiceModel: vi.fn(),
    setVocabulary: vi.fn(),
  };
});

const FakeLocalListener = localMock.FakeLocalListener;

// The engine the provider actually created (there is at most one at a time,
// except for the instant between a device change destroying one and the
// replacement being constructed, which restartEngine() in AssistantProvider
// bridges without the conversation ever noticing).
const local = (): InstanceType<typeof FakeLocalListener> => {
  const l = FakeLocalListener.instances.at(-1);
  if (!l) throw new Error('the assistant never created a LocalListener');
  return l;
};

// --- the mouth (same fakes as AssistantVoice.test.tsx) -----------------------

class FakeUtterance {
  lang = '';
  voice: any = null;
  rate = 1;
  pitch = 1;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onstart: (() => void) | null = null;
  constructor(public text: string) {}
}

class FakeSpeechSynthesis {
  speaking = false;
  spoken: string[] = [];
  private current: FakeUtterance | null = null;
  getVoices() {
    return [];
  }
  cancel() {
    this.speaking = false;
    this.current = null;
  }
  speak(u: any) {
    this.speaking = true;
    this.current = u;
    this.spoken.push(u.text);
    queueMicrotask(() => u.onstart?.());
  }
  finish() {
    const u = this.current;
    this.speaking = false;
    this.current = null;
    u?.onend?.();
  }
}

let synth: FakeSpeechSynthesis;
function stubSynth() {
  synth = new FakeSpeechSynthesis();
  vi.stubGlobal('speechSynthesis', synth);
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
}

const finishSpeaking = () =>
  act(async () => {
    synth.finish();
    await Promise.resolve();
  });

// --- the desktop bridge -------------------------------------------------------

// The shell's own defaults, minus the overlay: these tests render the in-app
// panel, which is the half of AssistantProvider that the overlay replaces.
const DESKTOP_PREFS: DesktopPrefs = {
  wakeWord: true,
  wakeWordPhrase: 'Hey Friday',
  hotkey: 'CommandOrControl+Shift+Space',
  pushToTalk: true,
  overlay: false,
  openAtLogin: false,
  closeToTray: true,
};

// What the tray and the global shortcut send, captured so a test can press the
// shortcut the way the shell does.
let assistantSignal: ((msg: DesktopAssistantMessage) => void) | null = null;
const pressShortcut = (action: DesktopAssistantMessage['action']) => {
  if (!assistantSignal) throw new Error('the assistant never subscribed to the shell');
  act(() => assistantSignal!({ action }));
};

function stubDesktop(prefs: DesktopPrefs = DESKTOP_PREFS) {
  assistantSignal = null;
  const bridge = {
    desktop: true as const,
    platform: 'win32',
    version: vi.fn(() => Promise.resolve('1.0.0')),
    getPrefs: vi.fn(() => Promise.resolve(prefs)),
    setPrefs: vi.fn((patch: Partial<DesktopPrefs>) => Promise.resolve({ ...prefs, ...patch })),
    show: vi.fn(() => Promise.resolve()),
    checkForUpdates: vi.fn(() => Promise.resolve()),
    installUpdate: vi.fn(() => Promise.resolve()),
    onUpdate: vi.fn(() => () => {}),
    onAssistant: vi.fn((cb: (msg: DesktopAssistantMessage) => void) => {
      assistantSignal = cb;
      return () => {
        assistantSignal = null;
      };
    }),
    onPrefs: vi.fn(() => () => {}),
  };
  vi.stubGlobal('friday', bridge);
  return bridge;
}

// --- rendering, mirroring AssistantVoice.test.tsx -----------------------------

type Reply = Record<string, unknown>;

// What the fake server answers on the operator's routes; unset, they all fail, as in a tab with no operator.
let computerReply: ((url: string, opts: { method?: string; body?: string }) => unknown) | null = null;

// Step 4.2: a turn goes out on the streaming route, so that is what the fake
// server answers on, as a real event stream. It sends the result and no prose
// deltas - what a brain that wrote nothing before its marker line produces -
// because what these tests are about is the offline engine, not the mouth;
// speaking a reply as it is written is pinned in conversation.test.ts.
function sse(name: string, payload: unknown): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`));
      controller.close();
    },
  });
  return { ok: true, status: 200, statusText: 'OK', body } as unknown as Response;
}

// Every test in this file gets a brain that answers "ready" from the first
// poll unless it overrides `status`, so the readiness feature under test
// elsewhere does not put stray timers or fetches into tests that are not
// about it. A single status answers every poll the same way; an array is
// consumed one response per poll and then sticks on its last entry, which is
// how a test drives the brain from cold to warming to ready.
function renderApp(
  replies: Reply[],
  status: AssistantBrainStatus | AssistantBrainStatus[] = { talk: 'ready', query: 'ready', ready: true },
) {
  const queue = [...replies];
  const statusQueue = Array.isArray(status) ? [...status] : null;
  const said: string[] = [];
  const statusCalls: string[] = [];
  const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
    const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
    if (url === '/api/assistant/session') return json({ session: null, turns: [] });
    if (url === '/api/assistant/say' || url === '/api/assistant/say/stream') {
      said.push(JSON.parse(opts.body).text);
      const answer = queue.shift() ?? {
        session_id: 1,
        turn_id: 99,
        say: 'Nothing else.',
        actions: [],
        ui: [],
        done: false,
        cost_usd: 0,
      };
      return url.endsWith('/stream') ? sse('result', answer) : json(answer);
    }
    if (url === '/api/assistant/end') return json({ ok: true });
    if (url === '/api/assistant/prewarm') return json({ ok: true });
    if (url.startsWith('/api/assistant/status')) {
      statusCalls.push(url);
      const next = statusQueue ? (statusQueue.length > 1 ? statusQueue.shift()! : statusQueue[0]) : status;
      return json(next);
    }
    if (url.startsWith('/api/assistant/vocabulary')) return json({ words: [] });
    if (url.startsWith('/api/computer/') || url.startsWith('/api/assistant/skills/')) {
      const answer = computerReply?.(url, opts);
      if (answer !== undefined) return json(answer);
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
  return { fetchMock, said, statusCalls };
}

const reply = (over: Reply = {}): Reply => ({
  session_id: 1,
  turn_id: 1,
  say: 'Two are in review.',
  actions: [],
  ui: [],
  done: false,
  cost_usd: 0,
  ...over,
});

// Let the end-of-utterance timer fire and the turn go out, the way AssistantVoice.test.tsx does.
const pause = (ms = 320) =>
  act(async () => {
    await new Promise(r => setTimeout(r, ms));
  });

// Tap the orb: on the desktop, and in a browser without Web Speech, this is the
// only door into a spoken conversation.
async function openViaOrb(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
  await waitFor(() => expect(screen.getByRole('dialog', { name: 'Friday voice assistant' })).toBeInTheDocument());
  await waitFor(() => expect(local().setModeCalls).toContain('talk'));
}

async function advanceFakeTimers(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  FakeLocalListener.instances.length = 0;
  standbyToneMock.mockClear();
  computerReply = null;
  localStorage.clear();
});

describe('the assistant, offline engine', () => {
  it(
    'tapping the orb opens the HUD, listens with the offline engine, and speaks the reply',
    { timeout: 20_000 },
    async () => {
      stubDesktop();
      stubSynth();
      const user = userEvent.setup();
      const { said } = renderApp([reply({ say: 'Two are in review.' })]);

      await openViaOrb(user);

      act(() => local().hear("what's in review"));
      await pause();

      await waitFor(() => expect(said).toEqual(["what's in review"]));
      await waitFor(() => expect(synth.spoken).toEqual(['Two are in review.']));
      await finishSpeaking();

      // Answered, spoken, and still ready for the next thing said - no button to press.
      expect(local().currentMode).toBe('talk');
      expect(screen.getByRole('dialog', { name: 'Friday voice assistant' })).toBeInTheDocument();
    },
  );

  // The half-duplex safety net (docs/voice-fix-plan.md, step 2.2): the provider
  // forwards Friday's own speak start/end straight to the offline engine, which
  // is the only ear that has anything to do with it.
  it('tells the offline engine when Friday starts and stops speaking', { timeout: 20_000 }, async () => {
    stubDesktop();
    stubSynth();
    const user = userEvent.setup();
    const { said } = renderApp([reply({ say: 'Two are in review.' })]);
    await openViaOrb(user);

    act(() => local().hear("what's in review"));
    await pause();
    await waitFor(() => expect(said).toEqual(["what's in review"]));
    await waitFor(() => expect(local().speakingCalls).toEqual([true]));

    await finishSpeaking();
    await waitFor(() => expect(local().speakingCalls).toEqual([true, false]));
  });

  it('the wake word with a request opens the panel and sends it as the first turn', { timeout: 20_000 }, async () => {
    const bridge = stubDesktop();
    stubSynth();
    const { said } = renderApp([reply({ say: 'Two are waiting on you.' })]);
    await waitFor(() => expect(local().setModeCalls).toContain('wake'));

    act(() => local().wake('what is waiting on me'));

    expect(bridge.show).toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Friday voice assistant' })).toBeInTheDocument());
    await waitFor(() => expect(said).toEqual(['what is waiting on me']));
  });

  it('a bare wake word opens the panel and listens without sending anything', { timeout: 20_000 }, async () => {
    stubDesktop();
    stubSynth();
    const { said } = renderApp([]);
    await waitFor(() => expect(local().setModeCalls).toContain('wake'));

    act(() => local().wake(''));

    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Friday voice assistant' })).toBeInTheDocument());
    await pause();
    expect(said).toEqual([]);
  });

  // Step 5.2: the spelling a wake hit matched on is only worth remembering
  // once the conversation it opened actually sends a request to the brain.
  it('confirms the wake spelling once the conversation it opened sends a request', { timeout: 20_000 }, async () => {
    stubDesktop();
    stubSynth();
    const { said } = renderApp([reply({ say: 'Two are waiting on you.' })]);
    await waitFor(() => expect(local().setModeCalls).toContain('wake'));

    act(() => local().wake('what is waiting on me'));

    await waitFor(() => expect(said).toEqual(['what is waiting on me']));
    await waitFor(() => expect(local().confirmWakeCalls).toBe(1));
  });

  it('does not confirm a bare wake word until something is actually said', { timeout: 20_000 }, async () => {
    stubDesktop();
    stubSynth();
    const { said } = renderApp([reply({ say: 'Two are in review.' })]);
    await waitFor(() => expect(local().setModeCalls).toContain('wake'));

    act(() => local().wake(''));
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Friday voice assistant' })).toBeInTheDocument());
    await pause();
    expect(local().confirmWakeCalls).toBe(0);

    act(() => local().hear("what's in review"));
    await pause();

    await waitFor(() => expect(said).toEqual(["what's in review"]));
    expect(local().confirmWakeCalls).toBe(1);
  });

  it('drops the wake word said again mid-conversation as a nudge', { timeout: 20_000 }, async () => {
    stubDesktop();
    stubSynth();
    const user = userEvent.setup();
    const { said } = renderApp([reply({ say: 'Two are in review.' })]);
    await openViaOrb(user);

    act(() => local().hear('hey friday'));
    await pause();

    expect(said).toEqual([]);
    expect(screen.queryByText('Two are in review.')).not.toBeInTheDocument();
  });

  it(
    'shows something said while Friday is thinking as queued, and sends it as one follow-up',
    { timeout: 20_000 },
    async () => {
      stubDesktop();
      stubSynth();
      const user = userEvent.setup();
      const said: string[] = [];
      let resolveFirst: (() => void) | null = null;
      const firstHeld = new Promise<void>(r => {
        resolveFirst = r;
      });
      const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
        const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
        if (url === '/api/assistant/session') return json({ session: null, turns: [] });
        if (url === '/api/assistant/prewarm') return json({ ok: true });
        if (url.startsWith('/api/assistant/vocabulary')) return json({ words: [] });
        if (url === '/api/assistant/say') {
          said.push(JSON.parse(opts.body).text);
          if (said.length === 1) {
            await firstHeld;
            return json(reply({ say: 'Two are in review.' }));
          }
          return json(reply({ turn_id: 2, say: 'Moved it to ready.' }));
        }
        throw new Error(`unhandled fetch: ${url}`);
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

      await openViaOrb(user);
      act(() => local().hear("what's in review"));
      await pause();
      await waitFor(() => expect(said).toEqual(["what's in review"]));

      // Friday is still thinking (the first request is held open); say the next thing now.
      act(() => local().hear('move the login task to ready'));
      await pause();
      await waitFor(() => expect(screen.getByText(/answering that next/)).toBeInTheDocument());
      expect(said).toEqual(["what's in review"]);

      resolveFirst!();
      await waitFor(() => expect(said).toEqual(["what's in review", 'move the login task to ready']));
      // The overtaken reply is not read out; only the follow-up's answer will be.
      await waitFor(() => expect(screen.queryByText(/answering that next/)).not.toBeInTheDocument());
    },
  );

  it(
    'cuts Friday off the moment two interim words are heard while it is speaking (barge-in)',
    { timeout: 20_000 },
    async () => {
      stubDesktop();
      stubSynth();
      const user = userEvent.setup();
      const { said } = renderApp([
        reply({ say: 'Two are in review and one is blocked.' }),
        reply({ turn_id: 2, say: 'Opened it.' }),
      ]);
      await openViaOrb(user);

      act(() => local().hear("what's in review"));
      await pause();
      await waitFor(() => expect(synth.spoken).toEqual(['Two are in review and one is blocked.']));
      expect(synth.speaking).toBe(true);

      // A word or two must not cut it off; three words takes the floor.
      act(() => local().cb.onInterim('open'));
      expect(synth.speaking).toBe(true);
      act(() => local().cb.onInterim('open the'));
      expect(synth.speaking).toBe(true);
      act(() => local().cb.onInterim('open the login'));
      expect(synth.speaking).toBe(false);

      act(() => local().cb.onFinal('open the login task'));
      await pause();
      await waitFor(() => expect(said).toEqual(["what's in review", 'open the login task']));
    },
  );

  it('closes the mic to wake mode after a silence, with the wake word on', { timeout: 20_000 }, async () => {
    stubDesktop();
    stubSynth();
    vi.useFakeTimers();
    renderApp([]);
    fireEvent.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await advanceFakeTimers(0);
    expect(local().setModeCalls).toContain('talk');

    await advanceFakeTimers(SILENCE_MS + 10);

    expect(local().currentMode).toBe('wake');
  });

  // Step 5.3: the resting state shows standby - its own orb animation, its own
  // tooltip, no muted-mic icon - rather than looking exactly like idle, and the
  // drop into it (not the person closing the panel) is what plays the tone.
  it(
    'shows standby, with its tone, once a silence hands the mic back to the wake word',
    { timeout: 20_000 },
    async () => {
      stubDesktop();
      stubSynth();
      vi.useFakeTimers();
      renderApp([]);
      fireEvent.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
      await advanceFakeTimers(0);
      expect(local().setModeCalls).toContain('talk');
      expect(standbyToneMock).not.toHaveBeenCalled();

      await advanceFakeTimers(SILENCE_MS + 10);

      expect(local().currentMode).toBe('wake');
      expect(screen.getByRole('dialog', { name: 'Friday voice assistant' })).toBeInTheDocument();
      expect(screen.getByTitle('Listening for Friday')).toBeInTheDocument();
      expect(screen.queryByTitle('Stop listening')).not.toBeInTheDocument();
      expect(standbyToneMock).toHaveBeenCalledTimes(1);
    },
  );

  it('closes the mic entirely after a silence in a browser without Web Speech', { timeout: 20_000 }, async () => {
    // No stubDesktop(): not the desktop, and no SpeechRecognition stubbed either,
    // so the provider falls back to the offline engine exactly as a browser
    // lacking Web Speech would.
    stubSynth();
    vi.useFakeTimers();
    renderApp([]);
    fireEvent.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await advanceFakeTimers(0);
    expect(local().setModeCalls).toContain('talk');

    await advanceFakeTimers(SILENCE_MS + 10);

    expect(local().currentMode).toBe('off');
  });

  it(
    'returns the engine to wake mode on the desktop when the panel is closed with Escape',
    { timeout: 20_000 },
    async () => {
      stubDesktop();
      stubSynth();
      const user = userEvent.setup();
      renderApp([]);
      await openViaOrb(user);
      // Give the desktop preferences (loaded async) time to land before closing.
      await pause();

      fireEvent.keyDown(window, { key: 'Escape' });

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      await waitFor(() => expect(local().currentMode).toBe('wake'));
    },
  );

  it('goes to typing and back to voice without creating a second listener', { timeout: 20_000 }, async () => {
    stubDesktop();
    stubSynth();
    const user = userEvent.setup();
    const { said } = renderApp([reply({ say: 'Opened it.' }), reply({ turn_id: 2, say: 'Two are in review.' })]);
    await openViaOrb(user);
    const engine = local();

    await user.click(screen.getByTitle('Type instead'));
    await user.type(await screen.findByPlaceholderText('Type what you want done'), 'open the login task{Enter}');
    await waitFor(() => expect(said).toEqual(['open the login task']));

    await user.click(await screen.findByTitle('Switch to voice'));
    await waitFor(() => expect(engine.currentMode).toBe('talk'));

    act(() => engine.hear("what's in review"));
    await pause();
    await waitFor(() => expect(said).toEqual(['open the login task', "what's in review"]));

    expect(FakeLocalListener.instances).toHaveLength(1);
  });

  it(
    'destroys and recreates the listener in the same mode when the microphone changes',
    { timeout: 20_000 },
    async () => {
      stubDesktop();
      stubSynth();
      const user = userEvent.setup();
      renderApp([]);
      await openViaOrb(user);
      const first = local();

      // The microphone picker lives in the typed panel.
      await user.click(screen.getByTitle('Type instead'));
      const modeBefore = first.currentMode;

      await user.click(screen.getByRole('combobox', { name: 'Microphone' }));
      await user.click(await screen.findByRole('option', { name: 'Mic 2' }));

      await waitFor(() => expect(first.destroyed).toBe(true));
      await waitFor(() => expect(FakeLocalListener.instances).toHaveLength(2));
      expect(FakeLocalListener.instances[1].setModeCalls).toContain(modeBefore);
    },
  );

  it(
    'shows the microphone-blocked message and drops the conversation mic on an engine error',
    { timeout: 20_000 },
    async () => {
      stubDesktop();
      stubSynth();
      const user = userEvent.setup();
      renderApp([]);
      await openViaOrb(user);
      const engine = local();

      act(() => engine.cb.onError('not-allowed'));

      await waitFor(() =>
        expect(screen.getByText('Microphone access was blocked. Allow it and try again.')).toBeInTheDocument(),
      );
      // The talk-mode conversation mic is gone; on the desktop with the wake word
      // on that means falling back to wake standby, not off (stopMic() in
      // AssistantProvider.tsx), so "Hey Friday" still works after the error.
      expect(engine.currentMode).toBe('wake');
    },
  );

  // The echo guard (docs/voice-fix-plan.md, Finding A and step 2.1) through the
  // provider and the offline engine this time: the record of what Friday said
  // recently is what these two turn on.
  it('never sends an echo heard after Friday finished speaking', { timeout: 20_000 }, async () => {
    stubDesktop();
    stubSynth();
    const user = userEvent.setup();
    const { said } = renderApp([reply({ say: 'Two are in review.' })]);
    await openViaOrb(user);

    act(() => local().hear("what's in review"));
    await pause();
    await waitFor(() => expect(synth.spoken).toEqual(['Two are in review.']));
    await finishSpeaking();

    // The offline engine's transcript of Friday's own voice lands after the
    // sentence has finished playing; the guard remembers it for four seconds,
    // which is longer than the engine takes to deliver it.
    act(() => local().cb.onFinal('Two are in review.'));
    await pause();

    expect(said).toEqual(["what's in review"]);
  });

  it('sends only the person out of an echo they spoke over', { timeout: 20_000 }, async () => {
    stubDesktop();
    stubSynth();
    const user = userEvent.setup();
    const { said } = renderApp([reply({ say: "I'll let you know once it's done." })]);
    await openViaOrb(user);

    act(() => local().hear('is the draft ready'));
    await pause();
    await waitFor(() => expect(synth.spoken).toEqual(["I'll let you know once it's done."]));

    // One segment holding the tail of Friday's sentence and then the person,
    // the way the offline engine delivers an utterance that overlapped the reply.
    act(() => local().cb.onFinal("I'll let you know once it's done. move it to backlog"));
    await pause();

    expect(said).toEqual(['is the draft ready', 'move it to backlog']);
  });

  // Step 5.3: standby's "heard ..." pill only shows a near miss of the wake
  // word (Findings D: 275 wake-mode transcripts of ordinary conversation shown
  // on screen "feels like being listened to"), unless the debug checkbox is on.
  describe('the standby pill', () => {
    it('hides ordinary standby chatter that is nowhere near the wake word', { timeout: 20_000 }, async () => {
      stubDesktop();
      stubSynth();
      renderApp([]);
      await waitFor(() => expect(local().setModeCalls).toContain('wake'));

      act(() => local().heard('please check the login task', false));

      await pause(50);
      expect(screen.queryByText(/heard "please check the login task"/)).not.toBeInTheDocument();
    });

    it('shows a near miss of the wake word', { timeout: 20_000 }, async () => {
      stubDesktop();
      stubSynth();
      renderApp([]);
      await waitFor(() => expect(local().setModeCalls).toContain('wake'));

      act(() => local().heard('the fridge is empty', false));

      await waitFor(() =>
        expect(screen.getByText('heard "the fridge is empty" (not the wake word)')).toBeInTheDocument(),
      );
    });

    it('shows everything once "Show what standby hears" is switched on', { timeout: 20_000 }, async () => {
      stubDesktop();
      stubSynth();
      const user = userEvent.setup();
      renderApp([]);
      await waitFor(() => expect(local().setModeCalls).toContain('wake'));

      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      const checkbox = await screen.findByRole('checkbox', { name: 'Show what standby hears' });
      await user.click(checkbox);
      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

      act(() => local().heard('please check the login task', false));

      await waitFor(() =>
        expect(screen.getByText('heard "please check the login task" (not the wake word)')).toBeInTheDocument(),
      );
    });
  });

  // Step 6.1: while the desktop's wake word is armed, the warm process is
  // told to stay up rather than being reaped after 30 idle minutes; turning
  // the wake word off hands it back to that ordinary rule. The panel-open
  // prewarm (see the effect keyed on snap.open in AssistantProvider.tsx) is
  // untouched by any of this - it stays a plain call with no `keep` at all.
  describe('keeping the brain warm', () => {
    const prewarmBodies = (fetchMock: any) =>
      fetchMock.mock.calls
        .filter(([url]: [string]) => url === '/api/assistant/prewarm')
        .map(([, opts]: [string, any]) => JSON.parse(opts.body));

    it('sends keep: true once the wake word is armed', { timeout: 20_000 }, async () => {
      stubDesktop();
      stubSynth();
      const { fetchMock } = renderApp([]);

      await waitFor(() => expect(prewarmBodies(fetchMock)).toContainEqual({ keep: true }));
    });

    it('sends keep: false once the wake word is turned off', { timeout: 20_000 }, async () => {
      const bridge = stubDesktop();
      stubSynth();
      const user = userEvent.setup();
      const { fetchMock } = renderApp([]);
      await waitFor(() => expect(prewarmBodies(fetchMock)).toContainEqual({ keep: true }));

      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      const checkbox = await screen.findByRole('checkbox', { name: /Hey Friday/ });
      await user.click(checkbox);
      await waitFor(() => expect(bridge.setPrefs).toHaveBeenCalledWith({ wakeWord: false }));

      await waitFor(() => expect(prewarmBodies(fetchMock)).toContainEqual({ keep: false }));
    });

    it('leaves the panel-open prewarm a plain call with no keep flag', { timeout: 20_000 }, async () => {
      stubDesktop({ ...DESKTOP_PREFS, wakeWord: false });
      stubSynth();
      const { fetchMock } = renderApp([]);
      await waitFor(() => expect(prewarmBodies(fetchMock)).toContainEqual({ keep: false }));

      fireEvent.click(screen.getByRole('button', { name: 'Open Friday assistant' }));

      await waitFor(() => expect(prewarmBodies(fetchMock)).toContainEqual({}));
    });
  });

  // The server's warm CLI process takes 10 to 15 s cold, and used to just look
  // broken - nothing on screen said Friday was getting ready. brainReadiness.ts
  // polls GET /api/assistant/status; these pin what the panel does with what
  // that poll reports.
  describe('the brain waking up', () => {
    it(
      'shows the waking-up pill while the panel is closed, then "Friday is ready" for a few seconds, then nothing',
      { timeout: 20_000 },
      async () => {
        stubDesktop();
        stubSynth();
        renderApp(
          [],
          [
            { talk: 'cold', query: 'ready', ready: false },
            { talk: 'ready', query: 'ready', ready: true },
          ],
        );

        expect(
          await screen.findByText(/Friday is waking up|Loading the brain|Almost ready/, {}, { timeout: 3000 }),
        ).toBeInTheDocument();

        await waitFor(() => expect(screen.getByText('Friday is ready')).toBeInTheDocument(), { timeout: 4000 });

        await waitFor(() => expect(screen.queryByText('Friday is ready')).not.toBeInTheDocument(), {
          timeout: 5000,
        });
        // And nothing is left standing in for it - the whole point was that a
        // warm brain has nothing left to say about itself.
        expect(screen.queryByText(/Friday is waking up|Loading the brain|Almost ready/)).not.toBeInTheDocument();
      },
    );

    it('never flashes "Friday is ready" for a tab that opens already warm', { timeout: 20_000 }, async () => {
      stubDesktop();
      stubSynth();
      renderApp([]); // default status: ready from the first poll

      await pause(300);
      expect(screen.queryByText('Friday is ready')).not.toBeInTheDocument();
    });

    it(
      'shows the waking-up line instead of Listening in the voice HUD, and spins the orb, while warming',
      { timeout: 20_000 },
      async () => {
        stubDesktop();
        stubSynth();
        const user = userEvent.setup();
        renderApp([], { talk: 'warming', query: 'ready', ready: false });

        await openViaOrb(user);
        const dialog = screen.getByRole('dialog', { name: 'Friday voice assistant' });

        expect(
          await screen.findByText(/Friday is waking up|Loading the brain|Almost ready/, {}, { timeout: 3000 }),
        ).toBeInTheDocument();
        expect(screen.queryByText('Listening')).not.toBeInTheDocument();
        // The motion is the other half of the message: an idle-looking orb
        // would say nothing is happening, when the brain is in fact working.
        expect(dialog.querySelector('.orb-thinking')).not.toBeNull();
      },
    );

    // The panel opens landing in standby, not idle, whenever the wake word is
    // armed (its own "Listening for Friday" line is about the microphone, not
    // the brain, so it is left alone) - the wake word is off here so the panel
    // opens idle instead, which is one of the two states this line replaces.
    it(
      "shows the waking-up text on the typed panel's header and placeholder while warming",
      { timeout: 20_000 },
      async () => {
        stubDesktop({ ...DESKTOP_PREFS, wakeWord: false });
        stubSynth();
        const user = userEvent.setup();
        renderApp([], { talk: 'warming', query: 'ready', ready: false });

        await user.keyboard('{Control>}k{/Control}');
        const box = await screen.findByPlaceholderText('Friday is waking up...');
        expect(box).toBeInTheDocument();
        expect(
          await screen.findByText(/Friday is waking up|Loading the brain|Almost ready/, {}, { timeout: 3000 }),
        ).toBeInTheDocument();
      },
    );

    // If the person talks before the brain has caught up, the ordinary
    // "Thinking" line would make the long first wait look like nothing in
    // particular was different about it. The voice HUD shows the caption of
    // what you said while thinking rather than any "Thinking" text of its own
    // (the orb's spin carries that, by design), so this is exercised on the
    // typed panel - reached here through "Type instead" without dropping the
    // offline engine's own conversation - where the line is actually shown.
    // This holds the reply back to catch it while the turn is still in flight.
    it('explains the wait with its own thinking line when a turn is sent while the brain is warming', async () => {
      stubDesktop();
      stubSynth();
      let release: () => void = () => {};
      const held = new Promise<void>(res => {
        release = res;
      });
      const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
        const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
        if (url === '/api/assistant/session') return json({ session: null, turns: [] });
        if (url === '/api/assistant/prewarm') return json({ ok: true });
        if (url.startsWith('/api/assistant/status')) return json({ talk: 'warming', query: 'ready', ready: false });
        if (url.startsWith('/api/assistant/vocabulary')) return json({ words: [] });
        if (url === '/api/assistant/say' || url === '/api/assistant/say/stream') {
          await held;
          return url.endsWith('/stream') ? sse('result', reply()) : json(reply());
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
      await openViaOrb(user);
      await user.click(screen.getByTitle('Type instead'));
      await user.type(await screen.findByPlaceholderText('Friday is waking up...'), "what's in review{Enter}");

      // Both the header line and the busy line in the message list say it -
      // neither one is left saying the ordinary "Thinking".
      await waitFor(
        () => expect(screen.getAllByText('Friday is still waking up, one moment').length).toBeGreaterThan(0),
        { timeout: 4000 },
      );
      expect(screen.queryByText('Thinking')).not.toBeInTheDocument();

      release();
      await waitFor(() => expect(screen.queryByText('Friday is still waking up, one moment')).not.toBeInTheDocument());
    });
  });

  // Step 6.2: Friday used to promise "I'll let you know once it's done" and then
  // never say another word. These are the three things it now actually says on
  // its own, driven by the live events App.tsx's LiveUpdates feeds to live.ts
  // (see emitDraftEvent in improve.ts and emitRunEvent in runner.ts for the
  // payloads), and the much larger set of events it stays quiet about.
  describe('saying something without being asked', () => {
    const fire = (message: unknown) =>
      act(() => {
        emitLive(message as SseMessage);
      });

    // Everything up to the point where Friday has answered, stopped talking,
    // and is listening again - which is when an announcement is allowed.
    async function converse(answer: Reply, request = 'make a ticket for the login bug') {
      stubDesktop();
      stubSynth();
      const user = userEvent.setup();
      const { said } = renderApp([reply(answer)]);
      await openViaOrb(user);
      act(() => local().hear(request));
      await pause();
      await waitFor(() => expect(said).toEqual([request]));
      await waitFor(() => expect(synth.spoken).toHaveLength(1));
      await finishSpeaking();
    }

    it('announces the ticket it was asked to draft, once the draft is written', { timeout: 20_000 }, async () => {
      await converse({
        say: 'Drafting it now.',
        actions: [
          {
            type: 'create_task',
            ok: true,
            label: 'Drafting "the login bug" for review in Plan',
            project_id: 7,
            draft_id: 9,
          },
        ],
      });

      fire({
        type: 'draft_event',
        draft_id: 9,
        project_id: 7,
        event: { ts: '2026-09-05T10:00:00.000Z', type: 'ready', title: 'Fix the login redirect' },
      });

      const line = "The ticket 'Fix the login redirect' is ready in Plan. Want me to confirm it?";
      await waitFor(() => expect(synth.spoken.at(-1)).toBe(line));
      // The line is a turn in the conversation as well as a noise in the room,
      // so the next thing said is answered in the light of it; that it becomes
      // a turn is pinned in conversation.test.ts, where the machine can be read
      // without a HUD in the way.
    });

    it('says nothing about a draft this conversation never asked for', { timeout: 20_000 }, async () => {
      await converse({ say: 'Two are in review.' }, "what's in review");

      fire({
        type: 'draft_event',
        draft_id: 9,
        project_id: 7,
        event: { ts: '2026-09-05T10:00:00.000Z', type: 'ready', title: "Somebody else's ticket" },
      });

      await pause();
      expect(synth.spoken).toEqual(['Two are in review.']);
    });

    it('announces a run that is stuck on a question, and offers to read the options', { timeout: 20_000 }, async () => {
      await converse({ say: 'Two are in review.' }, "what's in review");

      fire({
        type: 'run_event',
        run_id: 12,
        task_id: 4,
        project_id: 7,
        event: {
          ts: '2026-09-05T10:00:00.000Z',
          type: 'question',
          stage: 'build',
          kind: 'choice',
          question_id: 5,
          question: 'Which environment should this deploy to?',
          options: ['staging', 'production'],
          task_title: 'Fix the login redirect',
        },
      });

      await waitFor(() =>
        expect(synth.spoken.at(-1)).toBe(
          "Run on 'Fix the login redirect' needs an answer: Which environment should this deploy to? Want me to read the options?",
        ),
      );
    });

    it('announces the end of a run this person started here', { timeout: 20_000 }, async () => {
      await converse(
        {
          say: 'Started it.',
          actions: [{ type: 'start_task', ok: true, label: 'Started FRI-4', task_id: 4, project_id: 7 }],
        },
        'start the login task',
      );

      fire({
        type: 'run_event',
        run_id: 12,
        task_id: 4,
        project_id: 7,
        event: {
          ts: '2026-09-05T10:00:00.000Z',
          type: 'run_done',
          pr_url: 'https://github.com/x/y/pull/3',
          task_title: 'Fix the login redirect',
          started_by: 7,
        },
      });

      await waitFor(() => expect(synth.spoken.at(-1)).toBe("The run on 'Fix the login redirect' is done."));
    });

    // The same run, ended by somebody else's hand: news for their screen, not
    // for this person's ears.
    it('says nothing about a run somebody else started', { timeout: 20_000 }, async () => {
      await converse(
        {
          say: 'Started it.',
          actions: [{ type: 'start_task', ok: true, label: 'Started FRI-4', task_id: 4, project_id: 7 }],
        },
        'start the login task',
      );

      fire({
        type: 'run_event',
        run_id: 12,
        task_id: 4,
        project_id: 7,
        event: {
          ts: '2026-09-05T10:00:00.000Z',
          type: 'run_done',
          task_title: 'Fix the login redirect',
          started_by: 21,
        },
      });

      await pause();
      expect(synth.spoken).toEqual(['Started it.']);
    });

    it('shows the announcement in the HUD after a draft event', { timeout: 20_000 }, async () => {
      await converse({
        say: 'Drafting it now.',
        actions: [
          {
            type: 'create_task',
            ok: true,
            label: 'Drafting "the login bug" for review in Plan',
            project_id: 7,
            draft_id: 9,
          },
        ],
      });

      fire({
        type: 'draft_event',
        draft_id: 9,
        project_id: 7,
        event: { ts: '2026-09-05T10:00:00.000Z', type: 'ready', title: 'Fix the login redirect' },
      });

      const announcementText = "The ticket 'Fix the login redirect' is ready in Plan. Want me to confirm it?";
      // The announcement is spoken and shown in the HUD at the same time
      await waitFor(() => expect(synth.spoken.at(-1)).toBe(announcementText));
      // The HUD shows the announcement text in a live region
      await waitFor(() => expect(screen.getByText(announcementText)).toBeInTheDocument());
    });
  });

  // Step 1e: the operator's job on screen. A turn that started a job carries its
  // id; the card is seeded from the detail route and then kept current by the
  // job_event messages on the live stream.
  describe('an operator job', () => {
    const fire = (message: unknown) =>
      act(() => {
        emitLive(message as SseMessage);
      });
    const jobEvent = (event: Record<string, unknown>, userId = 7) => ({
      type: 'job_event',
      job_id: 5,
      user_id: userId,
      event,
    });
    const job = (status: string) => ({
      id: 5,
      user_id: 7,
      session_id: 1,
      project_id: null,
      goal: 'tidy the desktop',
      status,
      model: '',
      attempt: 1,
      summary: '',
      cost_usd: 0,
      created_at: '2026-10-01T10:00:00.000Z',
      updated_at: '2026-10-01T10:00:00.000Z',
      finished_at: null,
    });

    // Every operator route the panel can call, recorded; the detail route
    // answers a running job with nothing done yet.
    let posts: { url: string; body: unknown }[] = [];
    async function startJob() {
      stubDesktop();
      stubSynth();
      posts = [];
      computerReply = (url, opts) => {
        if (opts.method === 'POST') {
          posts.push({ url, body: JSON.parse(opts.body ?? '{}') });
          return { job: job('running') };
        }
        if (url === '/api/computer/jobs/5')
          return { job: job('running'), executions: [], confirmations: [], result: null };
        return undefined;
      };
      const user = userEvent.setup();
      const { said } = renderApp([
        reply({ say: 'On it.', actions: [{ type: 'operate', ok: true, label: 'Working on it', job_id: 5 }] }),
      ]);
      await openViaOrb(user);
      act(() => local().hear('tidy the desktop'));
      await pause();
      await waitFor(() => expect(said).toEqual(['tidy the desktop']));
      await waitFor(() => expect(synth.spoken).toHaveLength(1));
      await finishSpeaking();
      return user;
    }

    it('shows the running job in the HUD and stops it with a click', { timeout: 20_000 }, async () => {
      const user = await startJob();

      fire(
        jobEvent({ type: 'tool_call', tool: 'fs.list', risk: 'low', decision: 'allow', detail: 'list the desktop' }),
      );
      expect(await screen.findByText('list the desktop')).toBeInTheDocument();
      expect(screen.getByText('Working')).toBeInTheDocument();
      // The job line says what is happening; the voice prompts would contradict it.
      expect(screen.queryByText('Listening')).not.toBeInTheDocument();
      expect(screen.queryByText('Say what you want done.')).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Stop' }));
      await waitFor(() => expect(posts).toEqual([{ url: '/api/computer/jobs/5/stop', body: {} }]));
    });

    it('says steps in plain words and offers the skill chip in the HUD', { timeout: 20_000 }, async () => {
      const user = await startJob();

      fire(
        jobEvent({
          type: 'tool_call',
          tool: 'app.open',
          risk: 'low',
          decision: 'allow',
          detail: 'app.open {"name":"Calculator"}',
        }),
      );
      expect(await screen.findByText('Opened Calculator')).toBeInTheDocument();

      fire(jobEvent({ type: 'status', status: 'done' }));
      fire(jobEvent({ type: 'skill_proposed', version_id: 9, skill_id: 4, name: 'Open Calculator', is_new: true }));
      expect(await screen.findByText('Friday can remember how to do this: "Open Calculator"')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Yes' }));
      await waitFor(() => expect(posts).toEqual([{ url: '/api/assistant/skills/4/versions/9/accept', body: {} }]));
    });

    it('asks for a confirmation and sends Allow with its id', { timeout: 20_000 }, async () => {
      const user = await startJob();

      fire(jobEvent({ type: 'confirmation', confirmation_id: 3, tool: 'fs.delete', summary: 'delete old.txt' }));
      fire(jobEvent({ type: 'status', status: 'waiting' }));
      expect(await screen.findByText('Friday wants to: delete old.txt')).toBeInTheDocument();
      expect(screen.getByText('Needs your OK')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Allow' }));
      await waitFor(() =>
        expect(posts).toEqual([{ url: '/api/computer/jobs/5/confirm', body: { confirmation_id: 3 } }]),
      );
    });

    it('speaks the job summary once, in voice mode, for its owner only', { timeout: 20_000 }, async () => {
      await startJob();

      fire(jobEvent({ type: 'summary', summary: 'Somebody else got a summary' }, 21));
      await pause();
      expect(synth.spoken).toEqual(['On it.']);

      fire(jobEvent({ type: 'summary', summary: 'Moved four files into Archive' }));
      fire(jobEvent({ type: 'summary', summary: 'Moved four files into Archive' }));
      await waitFor(() => expect(synth.spoken.at(-1)).toBe('Moved four files into Archive.'));
      expect(synth.spoken.filter(s => s.startsWith('Moved'))).toHaveLength(1);
    });
  });
});

// "Press once to start, again to stop" (Settings > Personal > Voice assistant, and
// the only mode a system that never reports a shortcut being let go can offer).
// The shell cannot tell the two presses apart - it does not know whether the
// microphone is live - so it asks for a toggle and the window decides, which means
// the second press has to be tested here rather than in the shell.
describe('the talk shortcut, pressed rather than held', () => {
  it('starts a spoken conversation on the first press', { timeout: 20_000 }, async () => {
    stubDesktop({ ...DESKTOP_PREFS, pushToTalk: false });
    stubSynth();
    renderApp([]);
    await waitFor(() => expect(local().setModeCalls).toContain('wake'));

    pressShortcut('toggle');

    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Friday voice assistant' })).toBeInTheDocument());
    await waitFor(() => expect(local().setModeCalls).toContain('talk'));
  });

  it('sends what was said and shuts the ear on the second press', { timeout: 20_000 }, async () => {
    stubDesktop({ ...DESKTOP_PREFS, pushToTalk: false });
    stubSynth();
    const { said } = renderApp([reply({ say: 'Two are in review.' })]);
    await waitFor(() => expect(local().setModeCalls).toContain('wake'));

    pressShortcut('toggle');
    await waitFor(() => expect(local().setModeCalls).toContain('talk'));
    act(() => local().hear("what's in review"));

    pressShortcut('toggle');

    await waitFor(() => expect(said).toEqual(["what's in review"]));
    // The ear is really off: the engine is back on the wake lane, which is the one
    // thing a second press that only ever started would never have done.
    await waitFor(() => expect(local().setModeCalls.at(-1)).toBe('wake'));
    await waitFor(() => expect(screen.queryByTitle('Stop listening')).not.toBeInTheDocument());
  });

  it('stops on the second press even with nothing said into it', { timeout: 20_000 }, async () => {
    stubDesktop({ ...DESKTOP_PREFS, pushToTalk: false });
    stubSynth();
    const { said } = renderApp([]);
    await waitFor(() => expect(local().setModeCalls).toContain('wake'));

    pressShortcut('toggle');
    await waitFor(() => expect(local().setModeCalls).toContain('talk'));

    pressShortcut('toggle');

    // Nothing was transcribed, so it waits out the tail for a final that never
    // comes and then closes the microphone rather than listening for ever.
    await waitFor(() => expect(local().setModeCalls.at(-1)).toBe('wake'), { timeout: 8000 });
    expect(said).toEqual([]);
  });
});

// The wake word is a preference, so every label that names it has to follow it.
// Saying "Listening for Friday" while only "Computer" wakes it is worse than
// saying nothing: it tells the person to use a phrase that no longer works.
describe('what the widget calls the wake word', () => {
  it('names the configured one while standby is armed', { timeout: 20_000 }, async () => {
    stubDesktop({ ...DESKTOP_PREFS, wakeWordPhrase: 'Okay Computer' });
    stubSynth();
    renderApp([]);
    await waitFor(() => expect(local().setModeCalls).toContain('wake'));

    const orb = screen.getByRole('button', { name: 'Open Friday assistant' });
    await waitFor(() => expect(orb.title).toContain('Listening for Computer'));
    expect(orb.title).not.toContain('Friday -');
    // The standby badge on the orb says the same thing.
    expect(screen.getByTitle('Listening for Computer')).toBeInTheDocument();
  });

  it('names it in the HUD hint and on the switch, and in the header line', { timeout: 20_000 }, async () => {
    stubDesktop({ ...DESKTOP_PREFS, wakeWordPhrase: 'Okay Computer' });
    stubSynth();
    const user = userEvent.setup();
    renderApp([]);
    await waitFor(() => expect(local().setModeCalls).toContain('wake'));

    // The voice HUD resting in standby: open, with the ear turned back off, which is
    // the state whose whole job is to explain how to carry on.
    await user.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await waitFor(() => expect(local().setModeCalls).toContain('talk'));
    await user.click(screen.getByTitle('Stop listening'));

    expect(await screen.findByText('Say "Computer" or tap the orb to continue')).toBeInTheDocument();
    expect(screen.queryByText(/Say "Friday"/)).not.toBeInTheDocument();
    // The HUD's own mic button, now the way back in.
    expect(screen.getByTitle('Listening for Computer')).toBeInTheDocument();

    // And the typed panel: its header line and the wake-word switch.
    await user.click(screen.getByTitle('Type instead'));
    expect(await screen.findByLabelText(/Okay Computer/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Hey Friday/)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Listening for Computer')).toBeInTheDocument());
  });
});
