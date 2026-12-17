import { describe, it, expect, vi } from 'vitest';
import { makeOwner, withApp } from '../test/fixtures.js';
import { HttpError } from '../util.js';

interface SayStream {
  onDelta(text: string): void;
  onReset(): void;
}

const say = vi.fn(
  async (
    _user: unknown,
    _text: string,
    _ctx: { clickables?: string[]; scrollables?: string[]; draft?: { id: number | null } | null },
    _screen?: unknown,
    _stream?: SayStream | null,
  ) => ({ session_id: 1, turn_id: 1, say: 'Done.', actions: [], ui: [], done: false, cost_usd: 0 }),
);
const prewarm = vi.fn();
const releaseWarm = vi.fn();
type BrainState = 'cold' | 'warming' | 'ready';
interface BrainStatus {
  talk: BrainState;
  query: BrainState;
  ready: boolean;
}
const brainStatus = vi.fn((_userId: number): BrainStatus => ({ talk: 'ready', query: 'ready', ready: true }));
vi.mock('../services/assistant.js', () => ({
  say: (user: unknown, text: string, ctx: any, screen: any, stream: any) => say(user, text, ctx, screen, stream),
  history: () => ({ session: null, turns: [] }),
  prewarm: (...args: unknown[]) => prewarm(...args),
  releaseWarm: (...args: unknown[]) => releaseWarm(...args),
  endSession: () => {},
  brainStatus: (userId: number) => brainStatus(userId),
}));

const { assistantRouter } = await import('./assistant.js');

interface Reply {
  status: number;
  contentType: string;
  text: string;
  // The signed-in user the request was made as, so a test can assert what the
  // route passed on without hard-coding an id the fixtures allocate.
  userId: number;
}

// One request against a real HTTP server, so the streaming route is exercised
// over the wire it actually runs on rather than through a fake response object.
async function request(path: string, body: unknown): Promise<Reply> {
  const owner = makeOwner({ name: 'Jwal' });
  let reply: Reply = { status: 0, contentType: '', text: '', userId: owner.id };
  await withApp(owner.id, assistantRouter, async base => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    reply = {
      status: res.status,
      contentType: res.headers.get('content-type') ?? '',
      text: await res.text(),
      userId: owner.id,
    };
  });
  return reply;
}

async function post(body: unknown): Promise<void> {
  await request('/api/assistant/say', body);
}

// A plain GET against the real HTTP server, for the routes that take no body.
async function get(path: string): Promise<Reply> {
  const owner = makeOwner({ name: 'Jwal' });
  let reply: Reply = { status: 0, contentType: '', text: '', userId: owner.id };
  await withApp(owner.id, assistantRouter, async base => {
    const res = await fetch(`${base}${path}`);
    reply = {
      status: res.status,
      contentType: res.headers.get('content-type') ?? '',
      text: await res.text(),
      userId: owner.id,
    };
  });
  return reply;
}

// The frames of a server-sent event stream, as name and payload.
function frames(text: string): { name: string; data: any }[] {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map(frame => {
      let name = 'message';
      let data = '';
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) name = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      return { name, data: data ? JSON.parse(data) : null };
    });
}

// Task #43: the screen the browser reports is what click is allowed to reach,
// so it is bounded and tidied here before it ever reaches a prompt.
describe('POST /assistant/say', () => {
  it('passes the screen labels through, trimmed, and capped', async () => {
    await post({
      text: 'press it',
      context: {
        path: '/projects/7/board',
        project_id: 7,
        clickables: ['  Task   actions ', 'x'.repeat(80), '', ...Array.from({ length: 60 }, (_, i) => `B${i}`)],
      },
    });
    const ctx = say.mock.calls[0][2];
    expect(ctx.clickables![0]).toBe('Task actions');
    expect(ctx.clickables![1]).toHaveLength(60);
    expect(ctx.clickables).toHaveLength(40);
    expect(ctx.clickables).not.toContain('');
  });

  it('leaves the screen empty when the browser sent nothing', async () => {
    say.mockClear();
    await post({ text: 'hello', context: { path: '/' } });
    expect(say.mock.calls[0][2].clickables).toEqual([]);
    expect(say.mock.calls[0][2].scrollables).toEqual([]);
  });

  // Task #52: the scrollable regions are bounded the same way, and their order is
  // kept: the first is what a plain "scroll down" moves.
  it('passes the scrollable regions through in order, trimmed, and capped', async () => {
    say.mockClear();
    await post({
      text: 'scroll down',
      context: {
        path: '/projects/7/board',
        scrollables: ['  Plan  ', 'y'.repeat(60), '', ...Array.from({ length: 20 }, (_, i) => `R${i}`)],
      },
    });
    const ctx = say.mock.calls[0][2];
    expect(ctx.scrollables![0]).toBe('Plan');
    expect(ctx.scrollables![1]).toHaveLength(40);
    expect(ctx.scrollables).toHaveLength(8);
    expect(ctx.scrollables).not.toContain('');
  });

  // Task #46: the ticket open in the New Task dialog is not on the board, so the
  // browser is the only one who can say it is there.
  it('carries the draft open on screen, and says so when there is none', async () => {
    say.mockClear();
    await post({ text: 'discard this', context: { path: '/projects/7/board', draft: { id: '12' } } });
    expect(say.mock.calls[0][2].draft).toEqual({ id: 12 });

    say.mockClear();
    await post({ text: 'discard this', context: { path: '/projects/7/board', draft: { id: null } } });
    expect(say.mock.calls[0][2].draft).toEqual({ id: null });

    say.mockClear();
    await post({ text: 'hello', context: { path: '/projects/7/board' } });
    expect(say.mock.calls[0][2].draft).toBe(null);
  });
});

// Step 4.2: the same turn, answered as it is written, so the client can start
// speaking the first sentence instead of waiting for the actions to be worked
// out. Everything that makes something happen on the screen still rides on the
// one `result` at the end.
describe('POST /assistant/say/stream', () => {
  it('answers as an event stream: the prose as it is written, then the whole turn', async () => {
    say.mockImplementationOnce((_user, _text, _ctx, _screen, stream) => {
      stream!.onDelta('Two are ');
      stream!.onDelta('in review.');
      return Promise.resolve({
        session_id: 1,
        turn_id: 7,
        say: 'Two are in review.',
        actions: [],
        ui: [],
        done: false,
        cost_usd: 0,
      });
    });

    const res = await request('/api/assistant/say/stream', { text: 'what is in review', context: { path: '/' } });
    expect(res.status).toBe(200);
    expect(res.contentType).toContain('text/event-stream');
    expect(frames(res.text)).toEqual([
      { name: 'delta', data: { text: 'Two are ' } },
      { name: 'delta', data: { text: 'in review.' } },
      {
        name: 'result',
        data: { session_id: 1, turn_id: 7, say: 'Two are in review.', actions: [], ui: [], done: false, cost_usd: 0 },
      },
    ]);
  });

  it('passes the screen and the context through exactly as the plain route does', async () => {
    say.mockClear();
    await request('/api/assistant/say/stream', {
      text: 'press it',
      context: { path: '/projects/7/board', project_id: 7, clickables: ['  Retry  '] },
    });
    const [, text, ctx] = say.mock.calls[0];
    expect(text).toBe('press it');
    expect(ctx.clickables).toEqual(['Retry']);
  });

  it('reports a refusal as an error event rather than a broken stream', async () => {
    say.mockImplementationOnce(() =>
      Promise.reject(new HttpError(409, 'Friday is still working on the last thing you said')),
    );

    const res = await request('/api/assistant/say/stream', { text: 'again', context: { path: '/' } });
    expect(frames(res.text)).toEqual([
      { name: 'error', data: { status: 409, message: 'Friday is still working on the last thing you said' } },
    ]);
  });

  it('tells the client to drop prose that turned out to be a lookup', async () => {
    say.mockImplementationOnce((_user, _text, _ctx, _screen, stream) => {
      stream!.onDelta('Let me check.');
      stream!.onReset();
      stream!.onDelta('Two are in review.');
      return Promise.resolve({
        session_id: 1,
        turn_id: 8,
        say: 'Two are in review.',
        actions: [],
        ui: [],
        done: false,
        cost_usd: 0,
      });
    });

    const res = await request('/api/assistant/say/stream', { text: 'what is in review', context: { path: '/' } });
    expect(frames(res.text).map(f => f.name)).toEqual(['delta', 'reset', 'delta', 'result']);
  });
});

// Step 6.1: the desktop's wake-word effect asks for the warm process to stay
// up (keep: true) or to stop insisting on that (keep: false); anything else -
// the panel simply opening - is the plain prewarm from before this step.
describe('POST /assistant/prewarm', () => {
  it('prewarms plainly when no keep flag is sent', async () => {
    prewarm.mockClear();
    releaseWarm.mockClear();
    const res = await request('/api/assistant/prewarm', {});
    expect(prewarm).toHaveBeenCalledWith(res.userId, false);
    expect(releaseWarm).not.toHaveBeenCalled();
  });

  it('keeps the process warm when the wake word turns on', async () => {
    prewarm.mockClear();
    releaseWarm.mockClear();
    const res = await request('/api/assistant/prewarm', { keep: true });
    expect(prewarm).toHaveBeenCalledWith(res.userId, true);
    expect(releaseWarm).not.toHaveBeenCalled();
  });

  it('releases it instead of prewarming when the wake word turns off', async () => {
    prewarm.mockClear();
    releaseWarm.mockClear();
    const res = await request('/api/assistant/prewarm', { keep: false });
    expect(releaseWarm).toHaveBeenCalledWith(res.userId);
    expect(prewarm).not.toHaveBeenCalled();
  });
});

// Step 6.1: the panel polls this to show whether a spoken request would
// answer fast or pay for a cold start, instead of the request just seeming to hang.
describe('GET /assistant/status', () => {
  it('returns the brain status as-is when no prewarm was asked for', async () => {
    brainStatus.mockClear();
    prewarm.mockClear();
    brainStatus.mockReturnValueOnce({ talk: 'cold', query: 'cold', ready: false });
    const res = await get('/api/assistant/status');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({ talk: 'cold', query: 'cold', ready: false });
    expect(prewarm).not.toHaveBeenCalled();
  });

  it('kicks a prewarm when the talk process is cold and ?prewarm=1 was passed', async () => {
    brainStatus.mockClear();
    prewarm.mockClear();
    brainStatus
      .mockReturnValueOnce({ talk: 'cold', query: 'cold', ready: false })
      .mockReturnValueOnce({ talk: 'warming', query: 'warming', ready: false });
    const res = await get('/api/assistant/status?prewarm=1');
    expect(prewarm).toHaveBeenCalledWith(res.userId);
    // The response reflects the state right after the kick, not the stale
    // "cold" read from before it, so a poller sees it started immediately.
    expect(JSON.parse(res.text)).toEqual({ talk: 'warming', query: 'warming', ready: false });
  });

  it('does not prewarm again once the talk process is already warming or ready, even with the flag set', async () => {
    brainStatus.mockClear();
    prewarm.mockClear();
    brainStatus.mockReturnValueOnce({ talk: 'warming', query: 'cold', ready: false });
    const res = await get('/api/assistant/status?prewarm=1');
    expect(prewarm).not.toHaveBeenCalled();
    expect(JSON.parse(res.text)).toEqual({ talk: 'warming', query: 'cold', ready: false });
  });
});
