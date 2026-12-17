import { describe, it, expect, vi } from 'vitest';
import {
  OVERLAY_COMMANDS,
  applyCommand,
  contextFrom,
  isOverlayWindow,
  snapshotOf,
  type OverlayCommand,
} from './overlayBridge';
import type { AssistantContextValue } from './assistantContext';

// A context whose functions all record that they were called, so a press in the
// mirrored copy can be followed all the way back to the real one.
function fakeContext(): { ctx: AssistantContextValue; calls: [string, unknown[]][] } {
  const calls: [string, unknown[]][] = [];
  const ctx = {
    state: 'listening',
    open: true,
    voice: true,
    interim: 'move the login task',
    turns: [{ id: 1, role: 'user', text: 'hello', actions: [], created_at: '2026-10-01T00:00:00.000Z' }],
    error: null,
    queuedText: '',
    engineStatus: '',
    engineError: false,
    brainStatus: 'ready',
    wakeActive: true,
    heard: 'heard "fridge" (not the wake word)',
    debugHeard: false,
    micLevel: 0.4,
    speechProb: 0.9,
    usesLocalEngine: true,
    devices: [{ id: 'mic-1', label: 'Headset' }],
    deviceId: 'mic-1',
    voiceModel: 'tiny.en',
    ttsEngine: 'neural',
    ttsVoice: 'af_heart',
    speechAvailable: true,
    desktop: true,
    prefs: null,
    mode: 'voice',
    jobs: {},
    activeJob: null,
  } as unknown as AssistantContextValue;
  for (const fn of OVERLAY_COMMANDS) {
    (ctx as unknown as Record<string, unknown>)[fn] = (...args: unknown[]) => calls.push([fn, args]);
  }
  return { ctx, calls };
}

describe('snapshotOf', () => {
  it('carries the data and leaves every function behind', () => {
    const { ctx } = fakeContext();
    const snap = snapshotOf(ctx);
    expect(snap.state).toBe('listening');
    expect(snap.interim).toBe('move the login task');
    expect(snap.turns[0].text).toBe('hello');
    expect(snap.devices).toEqual([{ id: 'mic-1', label: 'Headset' }]);
    for (const value of Object.values(snap)) expect(typeof value).not.toBe('function');
    for (const fn of OVERLAY_COMMANDS) expect(fn in snap).toBe(false);
  });
  it('survives the structured clone an Electron message makes of it', () => {
    const { ctx } = fakeContext();
    expect(() => structuredClone(snapshotOf(ctx))).not.toThrow();
  });
});

describe('contextFrom', () => {
  it('reads the mirrored data and posts every call instead of making it', () => {
    const { ctx } = fakeContext();
    const posted: OverlayCommand[] = [];
    const mirror = contextFrom(snapshotOf(ctx), cmd => posted.push(cmd));
    expect(mirror.state).toBe('listening');
    expect(mirror.wakeActive).toBe(true);
    mirror.closePanel();
    void mirror.send('read me the board');
    void mirror.confirmJob(7, 3);
    mirror.navigate('/projects/1/board?task=2');
    expect(posted).toEqual([
      { fn: 'closePanel', args: [] },
      { fn: 'send', args: ['read me the board'] },
      { fn: 'confirmJob', args: [7, 3] },
      { fn: 'navigate', args: ['/projects/1/board?task=2'] },
    ]);
  });
  it('gives every relay a promise, so a caller may wait on one', async () => {
    const mirror = contextFrom(snapshotOf(fakeContext().ctx), () => {});
    await expect(mirror.send('hello')).resolves.toBeUndefined();
  });

  // `onClick={a.closePanel}` is the ordinary way to write a handler, and React calls
  // it with the click event. An event cannot be cloned, so the whole send throws and
  // the press is lost - which is how Close, End conversation and the mic button all
  // came to do nothing in the floating window. The panel is the same component in
  // both windows and does not get to know one of them is talking over IPC.
  it('drops an argument that could not cross a process boundary', () => {
    const posted: OverlayCommand[] = [];
    const mirror = contextFrom(snapshotOf(fakeContext().ctx), cmd => posted.push(cmd));
    const handler = mirror.closePanel as unknown as (e: unknown) => void;

    handler(new MouseEvent('click'));
    handler({ _reactName: 'onClick', target: document.body, view: window });

    expect(posted).toEqual([
      { fn: 'closePanel', args: [] },
      { fn: 'closePanel', args: [] },
    ]);
    for (const cmd of posted) expect(() => structuredClone(cmd)).not.toThrow();
  });

  it('keeps the arguments that can, in the position they were declared in', () => {
    const posted: OverlayCommand[] = [];
    const mirror = contextFrom(snapshotOf(fakeContext().ctx), cmd => posted.push(cmd));

    void mirror.confirmJob(7, 3);
    void mirror.setPrefs({ wakeWord: false, wakeWordPhrase: 'Okay Computer' });
    void mirror.openPanel({ voice: true });
    (mirror.sayToJob as unknown as (...a: unknown[]) => void)(7, 'go on', document.body, 'cut');

    expect(posted).toEqual([
      { fn: 'confirmJob', args: [7, 3] },
      { fn: 'setPrefs', args: [{ wakeWord: false, wakeWordPhrase: 'Okay Computer' }] },
      { fn: 'openPanel', args: [{ voice: true }] },
      // Cut at the first thing that cannot travel rather than closed up around it,
      // so nothing that does travel lands in another parameter's place.
      { fn: 'sayToJob', args: [7, 'go on'] },
    ]);
    for (const cmd of posted) expect(() => structuredClone(cmd)).not.toThrow();
  });
});

describe('applyCommand', () => {
  it('makes the call the overlay asked for', () => {
    const { ctx, calls } = fakeContext();
    applyCommand(ctx, { fn: 'send', args: ['read me the board'] });
    applyCommand(ctx, { fn: 'setPrefs', args: [{ wakeWord: false }] });
    expect(calls).toEqual([
      ['send', ['read me the board']],
      ['setPrefs', [{ wakeWord: false }]],
    ]);
  });
  it('ignores anything not on the list rather than calling it', () => {
    const { ctx, calls } = fakeContext();
    const dispose = vi.fn();
    (ctx as unknown as Record<string, unknown>).dispose = dispose;
    applyCommand(ctx, { fn: 'dispose' as OverlayCommand['fn'], args: [] });
    expect(dispose).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
  it('treats missing arguments as none', () => {
    const { ctx, calls } = fakeContext();
    applyCommand(ctx, { fn: 'closePanel', args: undefined as unknown as unknown[] });
    expect(calls).toEqual([['closePanel', []]]);
  });
});

describe('isOverlayWindow', () => {
  it('is false in the ordinary app', () => {
    expect(isOverlayWindow()).toBe(false);
  });
  it('is true when the shell says so', () => {
    const bridge = { overlay: true } as unknown as Window['friday'];
    window.friday = bridge;
    try {
      expect(isOverlayWindow()).toBe(true);
    } finally {
      delete window.friday;
    }
  });
});
