// The seam between the two windows the desktop assistant lives in.
//
// On the desktop the floating widget is its own transparent, always-on-top
// window, so it stays on screen with the workspace minimised. Everything that
// makes the assistant work - the microphone, the wake word, the turn-taking
// machine, the voice, the conversation with the server - stays in the main
// window: there is exactly one ear and one mouth on this machine, and forking
// them would mean two conversations racing each other.
//
// So the overlay is a mirror. The main window sends the whole assistant context,
// minus its functions, across to the overlay after every change (snapshotOf);
// the overlay renders the ordinary AssistantPanel against it (contextFrom) and
// posts every press, every typed line and every preference back as a command the
// main window applies to the real context (applyCommand). The panel itself does
// not know which window it is in.

import type { AssistantContextValue } from './assistantContext';

export const OVERLAY_PATH = '/overlay';

// The overlay window loads the same bundle at /overlay; the shell also flags it
// on the bridge, so a browser tab opened there for debugging still renders.
export const isOverlayWindow = (): boolean =>
  typeof window !== 'undefined' && (window.friday?.overlay === true || window.location.pathname === OVERLAY_PATH);

// Every function on the context, relayed rather than mirrored. Adding one to the
// context without adding it here is a type error in snapshotOf below, which would
// otherwise have to put a function into an IPC message.
export const OVERLAY_COMMANDS = [
  'setDebugHeard',
  'setDevice',
  'setModel',
  'setTtsEngine',
  'setTtsVoice',
  'setPrefs',
  'setMode',
  'openPanel',
  'closePanel',
  'toggleVoice',
  'send',
  'endConversation',
  'navigate',
  'enterFullScreen',
  'exitFullScreen',
  'confirmJob',
  'denyJob',
  'stopJob',
  'sayToJob',
  'acceptSkill',
  'rejectSkill',
] as const;

export type OverlayCommandName = (typeof OVERLAY_COMMANDS)[number];

export interface OverlayCommand {
  fn: OverlayCommandName;
  args: unknown[];
}

// What crosses to the overlay: the context with its functions taken out, so it is
// plain data Electron can structured-clone.
export type OverlaySnapshot = Omit<AssistantContextValue, OverlayCommandName>;

export function snapshotOf(a: AssistantContextValue): OverlaySnapshot {
  return {
    state: a.state,
    open: a.open,
    voice: a.voice,
    interim: a.interim,
    turns: a.turns,
    error: a.error,
    queuedText: a.queuedText,
    engineStatus: a.engineStatus,
    engineError: a.engineError,
    brainStatus: a.brainStatus,
    wakeActive: a.wakeActive,
    heard: a.heard,
    debugHeard: a.debugHeard,
    micLevel: a.micLevel,
    speechProb: a.speechProb,
    usesLocalEngine: a.usesLocalEngine,
    devices: a.devices,
    deviceId: a.deviceId,
    voiceModel: a.voiceModel,
    ttsEngine: a.ttsEngine,
    ttsVoice: a.ttsVoice,
    speechAvailable: a.speechAvailable,
    desktop: a.desktop,
    prefs: a.prefs,
    mode: a.mode,
    jobs: a.jobs,
    activeJob: a.activeJob,
    fullScreen: a.fullScreen,
  };
}

// Whether a value can cross a process boundary at all. Electron clones an IPC
// message structurally and throws on anything it cannot - which is every React
// synthetic event, every DOM node and every class instance.
function sendable(value: unknown): boolean {
  if (value === null) return true;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean' || type === 'undefined') return true;
  if (type !== 'object') return false;
  if (Array.isArray(value)) return value.every(sendable);
  const proto = Object.getPrototypeOf(value) as object | null;
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.values(value as Record<string, unknown>).every(sendable);
}

// The arguments a command can actually carry. A React handler wired straight to one
// of these - `onClick={a.closePanel}`, which is the ordinary way to write it - calls
// it with the click event, and an event cannot be cloned: the send throws and the
// press is simply lost. The panel is deliberately the same component in both
// windows, so it does not get to know that one of them is talking over IPC; this is
// where that is known. Trailing arguments are cut rather than filtered out, so what
// does travel keeps the position the function declared it in.
function sendableArgs(args: unknown[]): unknown[] {
  const first = args.findIndex(a => !sendable(a));
  return first === -1 ? args : args.slice(0, first);
}

// The context the overlay's panel reads: the mirrored data, plus one relay per
// function. A relay always resolves, so the panel's `void a.confirmJob(...)` and
// the promises it hands to JobCard behave the same in either window.
export function contextFrom(snap: OverlaySnapshot, post: (cmd: OverlayCommand) => void): AssistantContextValue {
  const relays = Object.fromEntries(
    OVERLAY_COMMANDS.map(fn => [
      fn,
      (...args: unknown[]) => {
        post({ fn, args: sendableArgs(args) });
        return Promise.resolve();
      },
    ]),
  );
  return { ...snap, ...relays } as AssistantContextValue;
}

// The main window's end: a command from the overlay is the same call the in-app
// panel would have made. Anything not on the list is ignored rather than trusted.
export function applyCommand(a: AssistantContextValue, cmd: OverlayCommand): void {
  if (!OVERLAY_COMMANDS.includes(cmd.fn)) return;
  const fn = a[cmd.fn] as unknown as (...args: unknown[]) => unknown;
  void fn(...(Array.isArray(cmd.args) ? cmd.args : []));
}
