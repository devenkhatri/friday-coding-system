// The bridge the desktop app's preload exposes. Absent in a browser.
import type { OverlayCommand, OverlaySnapshot } from './overlayBridge';

export interface DesktopPrefs {
  wakeWord: boolean;
  // What has to be said to wake it, "Hey Friday" unless Settings says otherwise.
  // Only the last word of the phrase has to be heard; see wakePhrase.ts.
  wakeWordPhrase: string;
  // The global shortcut that starts a conversation, as an Electron accelerator
  // ("CommandOrControl+Shift+Space").
  hotkey: string;
  // Hold the shortcut down to talk and let go to send, rather than pressing it
  // once to start and once to stop.
  pushToTalk: boolean;
  // Show the assistant as its own floating window over every other app, instead
  // of as an orb inside Friday's own window.
  overlay: boolean;
  openAtLogin: boolean;
  closeToTray: boolean;
  updateToken?: string;
}

export type DesktopUpdateEvent =
  | { type: 'checking' }
  | { type: 'available'; version: string; notes: string; date: string; current: string }
  | { type: 'progress'; percent: number; bytesPerSecond: number }
  | { type: 'downloaded'; version: string }
  | { type: 'none'; current: string }
  | { type: 'error'; message: string; needsToken: boolean; hasToken?: boolean };

// A screenshot of the primary display, base64, for one assistant turn.
export interface DesktopScreenshot {
  data: string;
  media_type: string;
}

// What the tray and the global shortcut ask the assistant to do. 'listen' opens a
// conversation; 'toggle' opens one or ends the sentence being spoken into the one
// already open, which is the shortcut pressed twice rather than held; 'release'
// ends that sentence because a held-down shortcut came up; 'stop' is the brake on
// the operator's hands.
export type DesktopAssistantMessage = { action: 'listen' | 'toggle' | 'release' | 'stop' };

export interface DesktopBridge {
  desktop: true;
  platform: string;
  // True only in the floating overlay window, so the same bundle can tell which
  // of the two windows it is in.
  overlay?: boolean;
  version: () => Promise<string>;
  getPrefs: () => Promise<DesktopPrefs>;
  setPrefs: (patch: Partial<DesktopPrefs>) => Promise<DesktopPrefs>;
  show: () => Promise<void>;
  checkForUpdates: () => Promise<void>;
  installUpdate: () => Promise<void>;
  // Older shells do not have it, so the web code must check before calling.
  captureScreen?: () => Promise<DesktopScreenshot | null>;
  // The OS folder chooser; null when the person cancelled. Absent on older shells,
  // which fall back to the server-side browser.
  pickFolder?: (opts?: { title?: string; defaultPath?: string }) => Promise<string | null>;
  // Whether a global accelerator can be registered on this machine right now, so
  // Settings can refuse one the OS has already given to something else.
  hotkeyAvailable?: (accelerator: string) => Promise<boolean>;
  // The overlay mirror (overlayBridge.ts). The main window publishes state and
  // receives commands; the overlay window does the opposite. Absent on older
  // shells, which keep the in-app orb.
  publishOverlayState?: (snapshot: OverlaySnapshot) => void;
  onOverlayState?: (cb: (snapshot: OverlaySnapshot) => void) => () => void;
  sendOverlayCommand?: (cmd: OverlayCommand) => void;
  onOverlayCommand?: (cb: (cmd: OverlayCommand) => void) => () => void;
  // The overlay window ignores the mouse so clicks reach the app underneath; this
  // turns that off for as long as the pointer is actually over the widget.
  setOverlayInteractive?: (on: boolean) => void;
  // And takes the keyboard, which it only wants while the typed panel is open -
  // the window is otherwise shown without focus so it never interrupts anything.
  setOverlayFocused?: (on: boolean) => void;
  // Told once the handlers below are attached: the shell holds a press in the
  // floating widget or on the talk hotkey until then, because a message on a
  // channel nothing has subscribed to yet is dropped without a sound. Absent on
  // older shells, which simply never held anything back.
  ready?: () => void;
  onUpdate: (cb: (msg: DesktopUpdateEvent) => void) => () => void;
  onAssistant: (cb: (msg: DesktopAssistantMessage) => void) => () => void;
  onPrefs: (cb: (prefs: DesktopPrefs) => void) => () => void;
}

declare global {
  interface Window {
    friday?: DesktopBridge;
  }
}
