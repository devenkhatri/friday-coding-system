import { contextBridge, ipcRenderer } from 'electron';

// What the web app can see of the desktop shell. Present only inside the app;
// the web code checks `window.friday` to know it is running on the desktop.
//
// Both of the app's windows load the same bundle through this same preload: the
// main window, which owns the microphone and the conversation, and the floating
// assistant overlay, which only draws. The shell tells them apart with an
// argument rather than by URL, so the flag is settled before the page runs.
const isOverlay = process.argv.includes('--friday-overlay');

contextBridge.exposeInMainWorld('friday', {
  desktop: true,
  platform: process.platform,
  overlay: isOverlay,
  version: (): Promise<string> => ipcRenderer.invoke('friday:version'),
  getPrefs: () => ipcRenderer.invoke('friday:prefs:get'),
  setPrefs: (patch: Record<string, unknown>) => ipcRenderer.invoke('friday:prefs:set', patch),
  show: () => ipcRenderer.invoke('friday:show'),
  checkForUpdates: () => ipcRenderer.invoke('friday:check-updates'),
  installUpdate: () => ipcRenderer.invoke('friday:install-update'),
  // A still of the primary display, taken only when the assistant asks to look.
  captureScreen: (): Promise<{ data: string; media_type: string } | null> =>
    ipcRenderer.invoke('friday:capture-screen'),
  // The OS folder chooser, for picking a project's folder. Null when cancelled.
  pickFolder: (opts?: { title?: string; defaultPath?: string }): Promise<string | null> =>
    ipcRenderer.invoke('friday:pick-folder', opts ?? {}),
  // Whether this machine would give Friday that key combination, so Settings can
  // refuse one another app has already taken.
  hotkeyAvailable: (accelerator: string): Promise<boolean> =>
    ipcRenderer.invoke('friday:hotkey:available', accelerator),
  // The overlay mirror. The main window publishes the assistant's state and
  // applies the commands that come back; the floating window does the opposite.
  // Both ends are exposed here because one preload serves both windows.
  publishOverlayState: (snapshot: unknown) => ipcRenderer.send('friday:overlay:state', snapshot),
  onOverlayState: (cb: (snapshot: unknown) => void) => {
    const handler = (_e: unknown, snapshot: unknown) => cb(snapshot);
    ipcRenderer.on('friday:overlay:state', handler);
    return () => ipcRenderer.off('friday:overlay:state', handler);
  },
  sendOverlayCommand: (cmd: unknown) => ipcRenderer.send('friday:overlay:command', cmd),
  onOverlayCommand: (cb: (cmd: unknown) => void) => {
    const handler = (_e: unknown, cmd: unknown) => cb(cmd);
    ipcRenderer.on('friday:overlay:command', handler);
    return () => ipcRenderer.off('friday:overlay:command', handler);
  },
  // The overlay window ignores the mouse so clicks reach whatever is underneath;
  // this takes the mouse back for as long as the pointer is over the widget.
  setOverlayInteractive: (on: boolean) => ipcRenderer.send('friday:overlay:interactive', on),
  // And the keyboard, which it takes only while there is something to type into.
  setOverlayFocused: (on: boolean) => ipcRenderer.send('friday:overlay:focus', on),
  // Update lifecycle: checking, available (with release notes), progress, downloaded, none, error.
  onUpdate: (cb: (msg: Record<string, unknown>) => void) => {
    const handler = (_e: unknown, msg: Record<string, unknown>) => cb(msg);
    ipcRenderer.on('friday:update', handler);
    return () => ipcRenderer.off('friday:update', handler);
  },
  // The page has its handlers attached. The shell holds anything it cannot afford
  // to lose - a press in the floating widget, the talk hotkey - until it hears this,
  // because these channels only exist once the web app has subscribed to them.
  ready: () => ipcRenderer.send('friday:ready'),
  // Fired by the tray, the global hotkey, or a preference change.
  onAssistant: (cb: (msg: { action: string }) => void) => {
    const handler = (_e: unknown, msg: { action: string }) => cb(msg);
    ipcRenderer.on('friday:assistant', handler);
    return () => ipcRenderer.off('friday:assistant', handler);
  },
  onPrefs: (cb: (prefs: Record<string, unknown>) => void) => {
    const handler = (_e: unknown, prefs: Record<string, unknown>) => cb(prefs);
    ipcRenderer.on('friday:prefs', handler);
    return () => ipcRenderer.off('friday:prefs', handler);
  },
});
