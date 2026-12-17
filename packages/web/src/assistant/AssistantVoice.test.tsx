import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AssistantProvider } from './AssistantProvider';

// The spoken path of the assistant, driven the way a person drives it: tap the
// orb, talk, hear the answer, talk again. jsdom has neither a microphone nor a
// mouth, so both are faked to behave the way Chrome's do - continuous
// recognition that emits interim text then a final phrase, and a synthesiser
// that reports when it has finished a sentence.

// --- the ears ---------------------------------------------------------------

class FakeRecognition {
  continuous = false;
  interimResults = false;
  lang = '';
  maxAlternatives = 1;
  onresult: ((ev: any) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  onend: (() => void) | null = null;
  started = false;
  static live: FakeRecognition | null = null;
  static starts = 0;

  start() {
    if (this.started) throw new Error('already started');
    this.started = true;
    FakeRecognition.starts++;
    FakeRecognition.live = this;
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    this.onend?.();
  }

  abort() {
    this.stop();
  }

  private emit(text: string, isFinal: boolean) {
    this.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: text }, isFinal, length: 1 }] });
  }

  // What the person is saying while they are still saying it.
  hearInterim(text: string) {
    this.emit(text, false);
  }
  // The recognizer's verdict on a finished phrase.
  hearFinal(text: string) {
    this.emit(text, true);
  }
}

// --- the mouth --------------------------------------------------------------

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
  // The browser reporting that the sentence has been read out.
  finish() {
    const u = this.current;
    this.speaking = false;
    this.current = null;
    u?.onend?.();
  }
}

function Where() {
  const loc = useLocation();
  return (
    <div data-testid="where">
      {loc.pathname}
      {loc.search}
    </div>
  );
}

type Reply = Record<string, unknown>;

// Step 4.2: a turn goes out on the streaming route, so that is what the fake
// server answers on - as a real event stream, so the client's SSE reading is
// exercised here too. It sends the result and no prose deltas, which is what a
// brain that wrote nothing before its marker line produces, and is the case the
// tests below are about; speaking a reply as it is written is pinned in
// conversation.test.ts and speech.test.ts, where the mouth can be driven
// sentence by sentence.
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

function renderApp(replies: Reply[], at = '/projects/7/board') {
  const queue = [...replies];
  const said: string[] = [];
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
    // Already warm by default, so the brain-readiness poll this file is not
    // testing settles in one call and stays out of every other test's way.
    if (url.startsWith('/api/assistant/status')) return json({ talk: 'ready', query: 'ready', ready: true });
    if (url.startsWith('/api/assistant/vocabulary')) return json({ words: [] });
    throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[at]}>
        <AssistantProvider>
          <Routes>
            <Route path="*" element={<Where />} />
          </Routes>
        </AssistantProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { fetchMock, said };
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

let synth: FakeSpeechSynthesis;

function stubBrowserVoice() {
  FakeRecognition.live = null;
  FakeRecognition.starts = 0;
  synth = new FakeSpeechSynthesis();
  vi.stubGlobal('SpeechRecognition', FakeRecognition);
  vi.stubGlobal('speechSynthesis', synth);
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
}

// The microphone the provider actually started.
const mic = (): FakeRecognition => {
  if (!FakeRecognition.live) throw new Error('the assistant never started the microphone');
  return FakeRecognition.live;
};

// One whole spoken utterance: some interim text, then the final phrase.
async function say(text: string) {
  await act(async () => {
    mic().hearInterim(text.split(' ').slice(0, 2).join(' '));
  });
  await act(async () => {
    mic().hearFinal(text);
  });
}

// Let the end-of-utterance timer fire and the turn go out. A phrase that reads
// as finished waits PAUSE_QUICK_MS (200ms); anything else waits PAUSE_MS (650ms).
const pause = (ms = 320) =>
  act(async () => {
    await new Promise(r => setTimeout(r, ms));
  });
const LONG_PAUSE = 800;

// Friday finishes reading its answer out loud.
const finishSpeaking = () =>
  act(async () => {
    synth.finish();
    await Promise.resolve();
  });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the assistant, spoken', () => {
  it('takes a spoken turn: hears it, sends it, speaks the answer, and listens again', { timeout: 20_000 }, async () => {
    stubBrowserVoice();
    const user = userEvent.setup();
    const { said } = renderApp([reply({ say: 'Two are in review.' })]);

    await user.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await waitFor(() => expect(FakeRecognition.live).not.toBeNull());

    await say("what's in review");
    await pause();

    await waitFor(() => expect(said).toEqual(["what's in review"]));
    await waitFor(() => expect(synth.spoken).toEqual(['Two are in review.']));
    await finishSpeaking();
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Friday voice assistant' })).toBeInTheDocument());
  });

  // The conversation can be ended by the brain, not only by the person: it
  // answers, says the conversation is over, and the panel closes. Opening it
  // again has to be a fresh conversation, not a dead one.
  it('still answers after Friday ended the previous conversation itself', { timeout: 20_000 }, async () => {
    stubBrowserVoice();
    const user = userEvent.setup();
    const { said } = renderApp([
      reply({ say: 'Nothing is waiting. Bye for now!', done: true }),
      reply({ turn_id: 2, say: 'Three are in review.' }),
    ]);

    await user.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await waitFor(() => expect(FakeRecognition.live).not.toBeNull());

    await say("what's waiting on me");
    await pause();
    await waitFor(() => expect(said).toEqual(["what's waiting on me"]));
    // The sign-off is read out, and then the panel closes on its own.
    await waitFor(() => expect(synth.spoken).toEqual(['Nothing is waiting. Bye for now!']));
    await finishSpeaking();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // A new conversation, exactly as before.
    await user.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await waitFor(() => expect(FakeRecognition.live).not.toBeNull());
    await say("what's in review");
    await pause();

    await waitFor(() => expect(said).toEqual(["what's waiting on me", "what's in review"]), { timeout: 3000 });
  });

  it('keeps taking turns: a second thing said in the same session is answered too', { timeout: 20_000 }, async () => {
    stubBrowserVoice();
    const user = userEvent.setup();
    const { said } = renderApp([
      reply({ say: 'Two are in review.' }),
      reply({ turn_id: 2, say: 'Moved it to ready.' }),
    ]);

    await user.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await waitFor(() => expect(FakeRecognition.live).not.toBeNull());

    await say("what's in review");
    await pause();
    await waitFor(() => expect(synth.spoken).toEqual(['Two are in review.']));
    await finishSpeaking();

    await say('move the login task to ready');
    await pause();
    await waitFor(() => expect(said).toEqual(["what's in review", 'move the login task to ready']));
    await waitFor(() => expect(synth.spoken).toEqual(['Two are in review.', 'Moved it to ready.']));
  });

  // Speaking over Friday takes the floor: it stops mid-sentence and what was
  // said becomes the next turn.
  it('stops speaking when spoken over and answers what was said instead', { timeout: 20_000 }, async () => {
    stubBrowserVoice();
    const user = userEvent.setup();
    const { said } = renderApp([
      reply({ say: 'Two are in review and one is blocked.' }),
      reply({ turn_id: 2, say: 'Opened it.' }),
    ]);

    await user.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await waitFor(() => expect(FakeRecognition.live).not.toBeNull());
    await say("what's in review");
    await pause();
    await waitFor(() => expect(synth.spoken).toEqual(['Two are in review and one is blocked.']));

    // Cutting in while it is still reading that out: no finishSpeaking() here.
    await say('open the login task');
    await pause();

    await waitFor(() => expect(said).toEqual(["what's in review", 'open the login task']));
  });

  // The echo guard lives in the turn-taking machine, not in either pair of ears,
  // so the browser recognizer is covered by it too: what Friday just said, heard
  // back through the microphone, is not a turn here either.
  it('does not answer its own voice on the browser recognizer', { timeout: 20_000 }, async () => {
    stubBrowserVoice();
    const user = userEvent.setup();
    const { said } = renderApp([reply({ say: 'Two are in review.' })]);

    await user.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await waitFor(() => expect(FakeRecognition.live).not.toBeNull());
    await say("what's in review");
    await pause();
    await waitFor(() => expect(synth.spoken).toEqual(['Two are in review.']));
    await finishSpeaking();

    await say('Two are in review.');
    await pause(LONG_PAUSE);

    expect(said).toEqual(["what's in review"]);
  });

  // "that's all" ends the conversation without troubling the brain.
  it('ends the conversation on a spoken goodbye', { timeout: 20_000 }, async () => {
    stubBrowserVoice();
    const user = userEvent.setup();
    const { said, fetchMock } = renderApp([reply()]);

    await user.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await waitFor(() => expect(FakeRecognition.live).not.toBeNull());
    await say("that's all");
    await pause(LONG_PAUSE);

    expect(said).toEqual([]);
    expect(fetchMock.mock.calls.some(([url]: any) => url === '/api/assistant/end')).toBe(true);
    await waitFor(() => expect(synth.spoken).toEqual(['Bye for now.']));
    await finishSpeaking();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  // A turn that fails on the server must not end the conversation: the person is
  // told, and the next thing they say still goes out.
  it('recovers from a failed turn and answers the next thing said', { timeout: 20_000 }, async () => {
    stubBrowserVoice();
    const user = userEvent.setup();
    const queue = [null, reply({ turn_id: 2, say: 'Two are in review.' })];
    const said: string[] = [];
    const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
      const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
      if (url === '/api/assistant/session') return json({ session: null, turns: [] });
      if (url === '/api/assistant/prewarm') return json({ ok: true });
      if (url.startsWith('/api/assistant/status')) return json({ talk: 'ready', query: 'ready', ready: true });
      if (url.startsWith('/api/assistant/vocabulary')) return json({ words: [] });
      if (url === '/api/assistant/say' || url === '/api/assistant/say/stream') {
        said.push(JSON.parse(opts.body).text);
        const next = queue.shift();
        if (!next)
          return url.endsWith('/stream')
            ? sse('error', { status: 500, message: 'Friday could not think that through' })
            : ({
                ok: false,
                status: 500,
                json: async () => ({ error: 'Friday could not think that through' }),
              } as Response);
        return url.endsWith('/stream') ? sse('result', next) : json(next);
      }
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
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await waitFor(() => expect(FakeRecognition.live).not.toBeNull());
    await say("what's in review");
    await pause();
    await waitFor(() => expect(said).toHaveLength(1));

    await say("what's in review");
    await pause();
    await waitFor(() => expect(said).toHaveLength(2), { timeout: 4000 });
    await waitFor(() => expect(synth.spoken).toEqual(['Two are in review.']));
  });

  // The orb in the HUD is the mic switch: off, then on again, and it still hears.
  it('hears again after the microphone is switched off and back on', { timeout: 20_000 }, async () => {
    stubBrowserVoice();
    const user = userEvent.setup();
    const { said } = renderApp([reply()]);

    await user.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await waitFor(() => expect(FakeRecognition.live).not.toBeNull());
    await user.click(screen.getByTitle('Stop listening'));
    await user.click(await screen.findByTitle('Start listening'));

    await say("what's in review");
    await pause();
    await waitFor(() => expect(said).toEqual(["what's in review"]));
  });

  // "Type instead" and back: the same conversation, one ear swapped for a keyboard.
  it('goes to typing and back to voice without losing the microphone', { timeout: 20_000 }, async () => {
    stubBrowserVoice();
    const user = userEvent.setup();
    const { said } = renderApp([reply({ say: 'Opened it.' }), reply({ turn_id: 2, say: 'Two are in review.' })]);

    await user.click(screen.getByRole('button', { name: 'Open Friday assistant' }));
    await waitFor(() => expect(FakeRecognition.live).not.toBeNull());
    await user.click(screen.getByTitle('Type instead'));
    await user.type(await screen.findByPlaceholderText('Type what you want done'), 'open the login task{Enter}');
    await waitFor(() => expect(said).toEqual(['open the login task']));

    await user.click(await screen.findByTitle('Switch to voice'));
    await waitFor(() => expect(FakeRecognition.live!.started).toBe(true));
    await say("what's in review");
    await pause();
    await waitFor(() => expect(said).toEqual(['open the login task', "what's in review"]));
  });
});
