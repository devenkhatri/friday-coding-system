import { describe, it, expect, vi, afterEach } from 'vitest';
import { ApiError, sayStream, type AssistantTurnResult } from './api';

// Step 4.2: a turn asked for over the streaming route. What matters here is the
// wire - that the prose reaches the caller as it arrives, that the turn itself
// is what comes back, and above all that nothing about the way it was asked for
// can lose a turn: anything wrong with the stream falls back to the plain route
// once, and never twice, because asking twice would run the same turn twice.

const result = (over: Partial<AssistantTurnResult> = {}): AssistantTurnResult => ({
  session_id: 1,
  turn_id: 7,
  say: 'Two are in review.',
  actions: [],
  ui: [],
  done: false,
  cost_usd: 0,
  ...over,
});

// One server-sent event stream, delivered in whatever chunks the test asks for,
// so a frame split across two reads is exercised rather than assumed away.
function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return { ok: true, status: 200, statusText: 'OK', body } as unknown as Response;
}

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

function collect() {
  const deltas: string[] = [];
  let resets = 0;
  return {
    deltas,
    get resets() {
      return resets;
    },
    stream: {
      onDelta: (text: string) => deltas.push(text),
      onReset: () => {
        resets++;
      },
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sayStream', () => {
  it('reports the prose as it arrives and answers with the turn', async () => {
    const fetchMock = vi.fn((_url: string) =>
      Promise.resolve(
        sseResponse([
          event('delta', { text: 'Two are ' }),
          event('delta', { text: 'in review.' }),
          event('result', result()),
        ]),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const c = collect();

    const r = await sayStream({ text: 'what is in review' }, c.stream);
    expect(c.deltas).toEqual(['Two are ', 'in review.']);
    expect(r.turn_id).toBe(7);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/assistant/say/stream']);
  });

  it('reads a frame that arrives split across two chunks', async () => {
    const whole = event('delta', { text: 'Two are in review.' }) + event('result', result());
    const fetchMock = vi.fn(() => Promise.resolve(sseResponse([whole.slice(0, 12), whole.slice(12)])));
    vi.stubGlobal('fetch', fetchMock);
    const c = collect();

    await sayStream({ text: 'what is in review' }, c.stream);
    expect(c.deltas).toEqual(['Two are in review.']);
  });

  it('takes the prose back when the server says it was a lookup, not the answer', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        sseResponse([event('delta', { text: 'Let me check.' }), event('reset', {}), event('result', result())]),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const c = collect();

    await sayStream({ text: 'what is in review' }, c.stream);
    expect(c.resets).toBe(1);
  });

  it('falls back to the plain route once when the streaming route is not there', async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === '/api/assistant/say/stream')
        return { ok: false, status: 404, statusText: 'Not Found', body: null } as unknown as Response;
      return { ok: true, status: 200, json: () => Promise.resolve(result({ turn_id: 9 })) } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    const c = collect();

    const r = await sayStream({ text: 'what is in review' }, c.stream);
    expect(r.turn_id).toBe(9);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/assistant/say/stream', '/api/assistant/say']);
  });

  it('takes back what it had already said before asking again on the plain route', async () => {
    const fetchMock = vi.fn((url: string) => {
      // The connection dies part-way through the reply.
      if (url === '/api/assistant/say/stream') {
        const encoder = new TextEncoder();
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(encoder.encode(event('delta', { text: 'Two are ' })));
              return;
            }
            controller.error(new Error('network error'));
          },
        });
        return { ok: true, status: 200, statusText: 'OK', body } as unknown as Response;
      }
      return { ok: true, status: 200, json: () => Promise.resolve(result({ turn_id: 9 })) } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    const c = collect();

    const r = await sayStream({ text: 'what is in review' }, c.stream);
    expect(c.deltas).toEqual(['Two are ']);
    // Whatever was spoken out of that half reply is about to be written again
    // from the beginning, so it has to be taken back first.
    expect(c.resets).toBe(1);
    expect(r.turn_id).toBe(9);
  });

  it('does not ask again when the server refused the turn on purpose', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        sseResponse([event('error', { status: 409, message: 'Friday is still working on the last thing you said' })]),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const c = collect();

    await expect(sayStream({ text: 'what is in review' }, c.stream)).rejects.toBeInstanceOf(ApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
