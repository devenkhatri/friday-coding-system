import {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  nativeTheme,
  globalShortcut,
  shell,
  ipcMain,
  utilityProcess,
  dialog,
  desktopCapturer,
  screen,
  systemPreferences,
  type UtilityProcess,
} from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';

// The Friday desktop app: the same web UI in its own window, with what a browser
// tab cannot give it - a tray icon, a global hotkey, an always-on microphone for
// "Hey Friday", launch at login, and a one-click installer that updates itself.
//
// The server is the same Node server, bundled into one file and run as a child
// process of the app, so the user installs nothing else. Data lives in the OS
// user-data folder, not in the install directory.

const PORT = Number(process.env.FRIDAY_PORT || 4520);
const URL = `http://localhost:${PORT}`;
const isDev = !app.isPackaged;

let win: BrowserWindow | null = null;
let overlay: BrowserWindow | null = null;
// The last assistant snapshot the main window published, replayed to an overlay
// that starts after it so the widget is never blank waiting for the next change.
let lastOverlayState: unknown = null;
let tray: Tray | null = null;
let server: UtilityProcess | null = null;
let quitting = false;

// Electron on Windows has no console to print to: everything worth knowing goes to a file.
function log(...parts: unknown[]): void {
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(
      path.join(dir, 'app.log'),
      new Date().toISOString() +
        ' ' +
        parts
          .map(p => (p instanceof Error ? (p.stack ?? p.message) : typeof p === 'string' ? p : JSON.stringify(p)))
          .join(' ') +
        '\n',
    );
  } catch {
    /* logging must never crash the app */
  }
}
const truncateMsg = (m: string) => (m.length > 600 ? m.slice(0, 600) + '…' : m);
const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
process.on('uncaughtException', err => log('uncaughtException', err));
process.on('unhandledRejection', err => log('unhandledRejection', err));
log('boot', { argv: process.argv, packaged: app.isPackaged, userData: app.getPath('userData') });

// The two defaults the web UI also names, in packages/web/src/assistant/hotkey.ts
// and wakePhrase.ts. They cannot be imported from there - the desktop app ships
// a bundle of the web build, never its source - so changing one means changing
// both; the settings page reads the saved value, so only a fresh install sees these.
export const DEFAULT_HOTKEY = 'CommandOrControl+Shift+Space';
export const DEFAULT_WAKE_PHRASE = 'Hey Friday';

// Holding the shortcut to talk is only possible where the OS repeats the
// accelerator while the keys stay down, which is how the release is read (see
// onHotkeyFired). Windows and X11 do; a macOS hot key fires once per press and
// never again, so there is no release to read there and a hold would simply cut
// the person off a second after they started. Where it cannot work the shortcut
// toggles instead, and that is also the default a fresh install gets - the web
// UI makes the same judgement in hotkey.ts, since it must not offer a mode this
// machine cannot honour.
export const HOLD_SUPPORTED = process.platform !== 'darwin';

interface Prefs {
  wakeWord: boolean;
  // What has to be said to wake it. Only the last word of the phrase has to be
  // heard; the renderer's wakePhrase.ts is what matches it.
  wakeWordPhrase: string;
  // The global shortcut that starts a conversation, as an Electron accelerator.
  hotkey: string;
  // Hold that shortcut to talk and let go to send, rather than pressing it once
  // to start and once to stop. Ignored where HOLD_SUPPORTED is false.
  pushToTalk: boolean;
  // Draw the assistant as its own floating window over every other app, rather
  // than as an orb inside Friday's window.
  overlay: boolean;
  openAtLogin: boolean;
  closeToTray: boolean;
  updateToken?: string;
}
const prefsFile = () => path.join(app.getPath('userData'), 'desktop-prefs.json');
const defaultPrefs: Prefs = {
  wakeWord: true,
  wakeWordPhrase: DEFAULT_WAKE_PHRASE,
  hotkey: DEFAULT_HOTKEY,
  pushToTalk: HOLD_SUPPORTED,
  overlay: true,
  openAtLogin: false,
  closeToTray: true,
};
function readPrefs(): Prefs {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(prefsFile(), 'utf8'));
    const saved = typeof raw === 'object' && raw !== null ? (raw as Partial<Prefs>) : {};
    return { ...defaultPrefs, ...saved };
  } catch {
    return defaultPrefs;
  }
}
function writePrefs(p: Prefs): void {
  fs.mkdirSync(path.dirname(prefsFile()), { recursive: true });
  fs.writeFileSync(prefsFile(), JSON.stringify(p, null, 2));
  app.setLoginItemSettings({ openAtLogin: p.openAtLogin, args: ['--hidden'] });
  registerTalkHotkey(p.hotkey);
  syncOverlay(p);
  // Only the main window: the overlay has no preferences of its own, it draws the
  // ones that reach it inside the assistant snapshot it mirrors.
  sendToPage('friday:prefs', p);
  buildTray();
}

// ---------- paths ----------

function resources(): string {
  return isDev ? path.resolve(__dirname, '..') : process.resourcesPath;
}
function serverEntry(): string {
  return path.join(resources(), 'server', 'server.mjs');
}
function webDist(): string {
  return isDev ? path.resolve(__dirname, '../../web/dist') : path.join(process.resourcesPath, 'web');
}
function iconPath(): string {
  const dir = isDev ? path.resolve(__dirname, '../build') : path.join(process.resourcesPath, 'build');
  return path.join(dir, process.platform === 'win32' ? 'icon.ico' : 'icon.png');
}

// ---------- server ----------

function healthy(): Promise<boolean> {
  return new Promise(resolve => {
    const req = http.get(`${URL}/api/health`, res => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1500, () => {
      req.destroy();
      resolve(false);
    });
  });
}

// Where the server keeps its data; the shell passes it as FRIDAY_DATA_DIR and
// reads the stop token from it.
function dataDir(): string {
  return path.join(app.getPath('userData'), 'data');
}

async function startServer(): Promise<void> {
  if (await healthy()) return; // a dev server or another instance already serves it
  const entry = serverEntry();
  if (!fs.existsSync(entry)) {
    dialog.showErrorBox(
      'Friday',
      `The server bundle is missing:\n${entry}\n\nRun "npm run build -w @friday/desktop" first.`,
    );
    app.quit();
    return;
  }
  const logDir = path.join(app.getPath('userData'), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const serverLog = fs.createWriteStream(path.join(logDir, 'server.log'), { flags: 'a' });
  server = utilityProcess.fork(entry, [], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      FRIDAY_DESKTOP: '1',
      FRIDAY_PORT: String(PORT),
      FRIDAY_DATA_DIR: dataDir(),
      FRIDAY_PROJECTS_DIR: path.join(app.getPath('userData'), 'projects'),
      FRIDAY_MEMORY_DIR: path.join(app.getPath('userData'), 'memory'),
      FRIDAY_WEB_DIST: webDist(),
      NODE_NO_WARNINGS: '1',
    },
  });
  server.stdout?.on('data', d => serverLog.write(d));
  server.stderr?.on('data', d => serverLog.write(d));
  server.on('exit', code => {
    log('server exited', code);
    server = null;
    if (!quitting) {
      const choice = dialog.showMessageBoxSync({
        type: 'error',
        buttons: ['Restart Friday', 'Quit'],
        message: `The Friday server stopped (code ${code}).`,
        detail: `Log: ${path.join(logDir, 'server.log')}`,
      });
      if (choice === 0) {
        app.relaunch();
      }
      app.quit();
    }
  });
  for (let i = 0; i < 60; i++) {
    if (await healthy()) return;
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('the server did not become healthy in 30 s');
}

// ---------- window ----------

function createWindow(hidden = false): BrowserWindow {
  const w = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 720,
    minHeight: 520,
    title: 'Friday',
    icon: iconPath(),
    backgroundColor: '#0a0c10',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: false,
      // This window keeps the microphone, the wake word and the conversation's
      // turn-taking timers even while it is hidden behind the floating overlay or
      // sitting in the tray. Chromium throttles timers in a hidden window to once
      // a minute, which would turn every pause and silence timeout into a hang.
      backgroundThrottling: false,
    },
  });
  // Fire-and-forget: a load failure here surfaces as a blank window, which the
  // renderer's own console-message/render-process-gone logging below explains.
  void w.loadURL(URL);
  // Renderer errors and the voice engine's own log lines go to app.log, so a
  // silent failure in the page can be read without opening devtools.
  w.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2 || /friday voice|assistant/i.test(message))
      log('renderer', level >= 2 ? 'ERROR' : 'info', truncateMsg(message));
  });
  w.webContents.on('render-process-gone', (_e, d) => log('renderer gone', d.reason));
  w.webContents.on('preload-error', (_e, p, err) => log('preload error', p, err));
  w.once('ready-to-show', () => {
    if (!hidden && !process.argv.includes('--hidden')) w.show();
  });
  // Nothing may be sent to the page until it says it is listening (see
  // 'friday:ready'); a reload puts it back to not listening.
  pageReady = false;
  w.webContents.on('did-start-loading', () => {
    if (win === w) pageReady = false;
  });
  w.on('close', e => {
    if (quitting) return;
    // Keeping it in the tray hides it rather than closing it - and so does the
    // floating widget, whatever that preference says: this window is where the
    // microphone, the conversation and the widget's own commands all live, so
    // destroying it would leave a widget on screen with nothing behind it.
    const prefs = readPrefs();
    if (!prefs.closeToTray && !prefs.overlay) return;
    e.preventDefault();
    w.hide();
  });
  // Closed for real. Everything that sends to the page checks this, and the window
  // is built again on demand (ensureWindow), so a stale handle is never touched -
  // its webContents throws "Object has been destroyed" if it is.
  w.on('closed', () => {
    if (win === w) {
      win = null;
      pageReady = false;
    }
  });
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(URL)) {
      void shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });
  // The mic and notifications are ours to grant: this is the app's own origin.
  const allowed = (permission: string) =>
    ['media', 'notifications', 'audioCapture', 'speaker-selection'].includes(permission);
  w.webContents.session.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed(permission)));
  w.webContents.session.setPermissionCheckHandler((_wc, permission) => allowed(permission));
  return w;
}

// The main window exists whether or not anyone is looking at it: it is where the
// microphone, the wake word and the conversation live, so the overlay and the
// hotkey both need it up, hidden if need be.
function ensureWindow(hidden = false): BrowserWindow {
  if (!win || win.isDestroyed()) win = createWindow(hidden);
  return win;
}

// ---------- talking to the main window's page ----------
//
// Two kinds of message, because the window may not be there. One kind the page can
// afford to miss: preferences it reads for itself when it mounts, update progress
// that is only worth drawing while it is open. The other kind it cannot - a press
// in the floating widget, or the talk hotkey - because that window is the only
// thing that has a microphone, a conversation and a command sink in it.
//
// "There" is not the same as "loaded", either: the preload registers a channel
// only when the web app subscribes to it, so a message sent between
// did-finish-load and the app mounting is dropped without a sound. The page says
// when it is listening, and anything that cannot be lost waits for that.
let pageReady = false;
const pending: { channel: string; payload: unknown }[] = [];
// Nobody signed in means nobody ever subscribes, so this cannot grow without end.
const PENDING_CAP = 8;

function sendToPage(channel: string, payload?: unknown): void {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send(channel, payload);
  } catch (err) {
    log('send failed', channel, err);
  }
}

function sendToAssistant(channel: string, payload: unknown): void {
  ensureWindow(true);
  if (pageReady) {
    sendToPage(channel, payload);
    return;
  }
  if (pending.length >= PENDING_CAP) pending.shift();
  pending.push({ channel, payload });
}

ipcMain.on('friday:ready', () => {
  pageReady = true;
  for (const m of pending.splice(0)) sendToPage(m.channel, m.payload);
});

function showWindow(): void {
  const w = ensureWindow();
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
}

// ---------- the floating overlay ----------
//
// The assistant as a window of its own: transparent, frameless, over every other
// app, and on screen whether Friday's workspace is open, minimised or in the
// tray. It only draws - it mirrors the main window's assistant and posts every
// press back (packages/web/src/assistant/overlayBridge.ts), so there is still one
// ear and one conversation on the machine.
//
// It ignores the mouse, so a click lands on whatever app is underneath; the page
// takes the mouse back for as long as the pointer is over the widget itself. The
// window is bigger than the widget on purpose: the widget sits at its
// bottom-right corner, and the rest is transparent and clicked straight through.
const OVERLAY_WIDTH = 680;
const OVERLAY_HEIGHT = 740;

function overlayBounds(): Electron.Rectangle {
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(OVERLAY_WIDTH, area.width);
  const height = Math.min(OVERLAY_HEIGHT, area.height);
  return { x: area.x + area.width - width, y: area.y + area.height - height, width, height };
}

function createOverlay(): BrowserWindow {
  const o = new BrowserWindow({
    ...overlayBounds(),
    title: 'Friday assistant',
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    acceptFirstMouse: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: false,
      backgroundThrottling: false,
      // How the page knows which of the two windows it is (see preload.ts).
      additionalArguments: ['--friday-overlay'],
    },
  });
  o.setAlwaysOnTop(true, 'screen-saver');
  o.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  o.setIgnoreMouseEvents(true, { forward: true });
  void o.loadURL(`${URL}/overlay`);
  o.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) log('overlay', 'ERROR', truncateMsg(message));
  });
  o.webContents.on('render-process-gone', (_e, d) => log('overlay gone', d.reason));
  // Whatever the main window last published, so an overlay that starts (or
  // restarts) after it has nothing to wait for.
  o.webContents.on('did-finish-load', () => {
    if (lastOverlayState !== null) o.webContents.send('friday:overlay:state', lastOverlayState);
  });
  // Never take focus on its own: the widget is not what the person was doing.
  o.once('ready-to-show', () => o.showInactive());
  o.on('closed', () => {
    if (overlay === o) overlay = null;
  });
  return o;
}

function ensureOverlay(): BrowserWindow | null {
  if (!readPrefs().overlay) return null;
  if (overlay && !overlay.isDestroyed()) return overlay;
  overlay = createOverlay();
  return overlay;
}

function syncOverlay(p: Prefs): void {
  if (p.overlay) {
    ensureOverlay();
    return;
  }
  if (overlay && !overlay.isDestroyed()) overlay.destroy();
  overlay = null;
}

function positionOverlay(): void {
  if (overlay && !overlay.isDestroyed()) overlay.setBounds(overlayBounds());
}

// 'listen' always starts a conversation; 'toggle' starts one or ends the sentence
// being spoken into the one already open, which only the window itself can tell
// apart - it is the only side that knows whether the microphone is live.
function talk(action: 'listen' | 'toggle' = 'listen'): void {
  // With the overlay on, the whole point is that talking does not drag the
  // workspace to the front. The window that listens is brought back regardless -
  // hidden, by sendToAssistant - and the message waits for its page either way.
  if (readPrefs().overlay) ensureOverlay();
  else showWindow();
  sendToAssistant('friday:assistant', { action });
}

// ---------- the talk hotkey ----------
//
// Electron's global shortcut has no key-up event: the OS only reports that the
// combination fired. Windows and X11 do repeat it for as long as the keys are
// held, so "released" is the moment those repeats stop - a generous wait for the
// first gap (the OS holds the first repeat back for up to a second) and a tight
// one for the gaps after it. That is press-to-start, release-to-stop without a
// system-wide keyboard hook.
//
// Where the OS does not repeat a hot key (macOS - see HOLD_SUPPORTED), and for
// anyone who would rather press once to start and again to stop, the shortcut
// toggles instead. The heuristic is never used on a platform it cannot work on,
// whatever the saved preference says, so a pref copied from another machine can
// never leave somebody cut off a second after they start talking.
const HOLD_FIRST_REPEAT_MS = 1300;
const HOLD_REPEAT_GAP_MS = 700;
let holdFires = 0;
let holdTimer: NodeJS.Timeout | null = null;
let talkHotkey = '';

function onHotkeyFired(): void {
  if (!HOLD_SUPPORTED || !readPrefs().pushToTalk) {
    talk('toggle');
    return;
  }
  if (holdFires === 0) talk('listen');
  holdFires++;
  if (holdTimer) clearTimeout(holdTimer);
  holdTimer = setTimeout(onHotkeyReleased, holdFires === 1 ? HOLD_FIRST_REPEAT_MS : HOLD_REPEAT_GAP_MS);
}

function onHotkeyReleased(): void {
  holdTimer = null;
  holdFires = 0;
  sendToAssistant('friday:assistant', { action: 'release' });
}

// Registering one accelerator and letting go of the last. A combination the OS
// has already given to something else, or one Electron cannot parse, must never
// leave the machine with no way to talk, so it falls back to the default.
function registerTalkHotkey(accelerator: string): boolean {
  const next = accelerator.trim();
  if (next && next === talkHotkey && globalShortcut.isRegistered(next)) return true;
  if (talkHotkey) {
    globalShortcut.unregister(talkHotkey);
    talkHotkey = '';
  }
  let ok = false;
  try {
    ok = !!next && globalShortcut.register(next, onHotkeyFired);
  } catch (err) {
    log('the talk hotkey was rejected', next, err);
  }
  if (ok) {
    talkHotkey = next;
    return true;
  }
  log('could not register the talk hotkey', next);
  return next === DEFAULT_HOTKEY ? false : registerTalkHotkey(DEFAULT_HOTKEY);
}

// Whether this machine would hand Friday that combination, so Settings can refuse
// one another app already owns rather than saving a shortcut that does nothing.
function hotkeyAvailable(accelerator: string): boolean {
  const acc = accelerator.trim();
  if (!acc) return false;
  if (acc === talkHotkey) return true;
  try {
    if (globalShortcut.isRegistered(acc)) return false;
    const ok = globalShortcut.register(acc, () => {});
    if (ok) globalShortcut.unregister(acc);
    return ok;
  } catch {
    return false;
  }
}

// The stop for the assistant's computer use. The server takes it by stop token (so it
// works with no session); the renderer is also told, so a window with a session posts the
// same stop - that covers a dev server this shell did not start.
async function stopHands(): Promise<void> {
  try {
    const token = fs.readFileSync(path.join(dataDir(), 'assistant', 'stop-token'), 'utf8').trim();
    if (token) {
      const res = await fetch(`${URL}/api/computer/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-friday-stop-token': token },
        body: JSON.stringify({ reason: 'desktop hotkey' }),
        signal: AbortSignal.timeout(3000),
      });
      log('stop requested', res.status);
    }
  } catch (err) {
    log('stop request failed', err);
  }
  // A window that is not there has no hands to stop; the token route above is what
  // actually stops them, and this only covers a page holding a session of its own.
  sendToPage('friday:assistant', { action: 'stop' });
}

// ---------- tray ----------

// The monochrome mark, white on a dark taskbar and ink on a light one; macOS
// gets a template image so the system recolors it.
function trayImage(): Electron.NativeImage {
  const dir = isDev ? path.resolve(__dirname, '../build') : path.join(process.resourcesPath, 'build');
  if (process.platform === 'darwin') {
    const img = nativeImage.createFromPath(path.join(dir, 'tray-dark.png'));
    img.setTemplateImage(true);
    return img.resize({ width: 18, height: 18 });
  }
  const dark = nativeTheme.shouldUseDarkColors;
  const img = nativeImage.createFromPath(path.join(dir, dark ? 'tray-light.png' : 'tray-dark.png'));
  return img.isEmpty() ? nativeImage.createFromPath(iconPath()) : img;
}

function buildTray(): void {
  const prefs = readPrefs();
  // Absent where holding a hot key cannot be read at all, rather than offered as a
  // switch that would quietly do nothing (see HOLD_SUPPORTED).
  const holdItem: Electron.MenuItemConstructorOptions[] = HOLD_SUPPORTED
    ? [
        {
          label: 'Hold the shortcut to talk',
          type: 'checkbox',
          checked: prefs.pushToTalk,
          click: item => writePrefs({ ...prefs, pushToTalk: item.checked }),
        },
      ]
    : [];
  const menu = Menu.buildFromTemplate([
    { label: 'Open Friday', click: showWindow },
    { label: 'Talk to Friday', accelerator: prefs.hotkey, click: () => talk('listen') },
    { label: "Stop Friday's hands", accelerator: 'CommandOrControl+Alt+Space', click: () => void stopHands() },
    { type: 'separator' },
    {
      label: `Listen for "${prefs.wakeWordPhrase}"`,
      type: 'checkbox',
      checked: prefs.wakeWord,
      click: item => writePrefs({ ...prefs, wakeWord: item.checked }),
    },
    {
      label: 'Float over other apps',
      type: 'checkbox',
      checked: prefs.overlay,
      click: item => writePrefs({ ...prefs, overlay: item.checked }),
    },
    ...holdItem,
    {
      label: 'Start at login',
      type: 'checkbox',
      checked: prefs.openAtLogin,
      click: item => writePrefs({ ...prefs, openAtLogin: item.checked }),
    },
    {
      label: 'Keep running when the window closes',
      type: 'checkbox',
      checked: prefs.closeToTray,
      click: item => writePrefs({ ...prefs, closeToTray: item.checked }),
    },
    { type: 'separator' },
    { label: 'Check for updates', click: () => void checkForUpdates(true) },
    { label: `Friday ${app.getVersion()}`, enabled: false },
    { type: 'separator' },
    {
      label: 'Quit Friday',
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
  if (!tray) {
    tray = new Tray(trayImage());
    tray.setToolTip('Friday');
    tray.on('click', showWindow);
    nativeTheme.on('updated', () => tray?.setImage(trayImage()));
  }
  tray.setContextMenu(menu);
}

// ---------- updates ----------

// Updates come from the private repo's GitHub releases. The app shows the
// release notes in its own window and installs only when the person says so;
// the token that lets an install read a private repo's releases is theirs,
// entered once in Settings, and never leaves the machine except to GitHub.
// electron-updater's setFeedURL takes `PublishConfiguration | AllPublishOptions`, a large
// union re-exported from builder-util-runtime (not a direct dependency here); this names
// only the GitHub-provider shape this app actually builds.
interface GithubFeedOptions {
  provider: 'github';
  owner: string;
  repo: string;
  private: boolean;
  token?: string;
}

let updaterReady = false;
let updateInfo: { version: string; notes: string; date: string } | null = null;
let downloading = false;

const sendUpdate = (payload: Record<string, unknown>) => sendToPage('friday:update', payload);

async function updater() {
  const { autoUpdater } = await import('electron-updater');
  if (updaterReady) return autoUpdater;
  updaterReady = true;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = {
    info: (m: unknown) => log('updater', m),
    warn: (m: unknown) => log('updater warn', m),
    error: (m: unknown) => log('updater error', m),
    debug: () => {},
  };
  autoUpdater.on('update-available', info => {
    const notes = Array.isArray(info.releaseNotes)
      ? info.releaseNotes.map(n => `## ${n.version}\n${n.note ?? ''}`).join('\n\n')
      : String(info.releaseNotes ?? '');
    updateInfo = { version: info.version, notes, date: info.releaseDate ?? '' };
    log('update available', info.version);
    sendUpdate({ type: 'available', ...updateInfo, current: app.getVersion() });
  });
  autoUpdater.on('update-not-available', () => sendUpdate({ type: 'none', current: app.getVersion() }));
  autoUpdater.on('download-progress', p =>
    sendUpdate({ type: 'progress', percent: Math.round(p.percent), bytesPerSecond: p.bytesPerSecond }),
  );
  autoUpdater.on('update-downloaded', info => {
    downloading = false;
    sendUpdate({ type: 'downloaded', version: info.version });
    quitting = true;
    autoUpdater.quitAndInstall();
  });
  autoUpdater.on('error', err => {
    downloading = false;
    const msg = String(err?.message ?? err);
    log('updater error', msg);
    // A private repo answers 404 to an updater with no token, and 401/403 to one
    // with a bad token. Both mean "ask for a token", so a wrong one can be replaced.
    const needsToken = /404|401|403|Not Found|Unauthorized|Bad credentials/i.test(msg);
    sendUpdate({ type: 'error', message: msg, needsToken, hasToken: !!readPrefs().updateToken?.trim() });
  });
  return autoUpdater;
}

async function checkForUpdates(interactive: boolean): Promise<void> {
  if (isDev) {
    if (interactive)
      sendUpdate({ type: 'error', message: 'Updates are only checked in the installed app.', needsToken: false });
    return;
  }
  try {
    const au = await updater();
    const token = readPrefs().updateToken?.trim();
    const feedOptions: GithubFeedOptions = {
      provider: 'github',
      owner: 'jwalkoshti21',
      repo: 'friday',
      private: !!token,
      token: token || undefined,
    };
    au.setFeedURL(feedOptions);
    showWindow();
    if (interactive) sendUpdate({ type: 'checking' });
    await au.checkForUpdates();
  } catch (err) {
    log('update check failed', err);
    if (interactive) sendUpdate({ type: 'error', message: errMessage(err), needsToken: !readPrefs().updateToken });
  }
}

async function installUpdate(): Promise<void> {
  if (isDev || !updateInfo || downloading) return;
  downloading = true;
  try {
    const au = await updater();
    await au.downloadUpdate();
  } catch (err) {
    downloading = false;
    sendUpdate({ type: 'error', message: errMessage(err), needsToken: false });
  }
}

// ---------- looking at the screen ----------
//
// The assistant can ask to see what the person is looking at. That is the whole
// primary display, not just Friday's window: the question is usually about
// something else on screen. It is a still picture, taken only when Friday asks
// for one, and it is never stored here - it goes straight to the turn that asked.

// Claude downscales anything larger, so sending more than this is only bytes.
const MAX_SCREEN_EDGE = 1568;
const SCREEN_QUALITY = 70;

async function captureScreen(): Promise<{ data: string; media_type: string } | null> {
  // macOS will not hand over the screen without the user's permission; asking
  // and being refused is a null, not a crash.
  if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
    log('screen capture is not permitted');
    return null;
  }
  const display = screen.getPrimaryDisplay();
  const { width, height } = display.size;
  const scale = Math.min(1, MAX_SCREEN_EDGE / Math.max(width, height));
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) },
  });
  const primary = sources.find(s => String(s.display_id) === String(display.id)) ?? sources[0];
  if (!primary || primary.thumbnail.isEmpty()) return null;
  return { data: primary.thumbnail.toJPEG(SCREEN_QUALITY).toString('base64'), media_type: 'image/jpeg' };
}

// ---------- ipc (the preload bridge) ----------

ipcMain.handle('friday:prefs:get', () => readPrefs());
ipcMain.handle('friday:prefs:set', (_e, patch: Partial<Prefs>) => {
  const next = { ...readPrefs(), ...patch };
  if (patch.updateToken !== undefined && !String(patch.updateToken).trim()) delete next.updateToken;
  writePrefs(next);
  return readPrefs();
});
ipcMain.handle('friday:version', () => app.getVersion());
ipcMain.handle('friday:show', () => showWindow());
ipcMain.handle('friday:check-updates', () => checkForUpdates(true));
ipcMain.handle('friday:install-update', () => installUpdate());
ipcMain.handle('friday:hotkey:available', (_e, accelerator: string) => hotkeyAvailable(String(accelerator ?? '')));

// The overlay mirror, relayed one hop through here because the two windows cannot
// talk to each other directly. State goes one way, presses come back the other.
ipcMain.on('friday:overlay:state', (_e, snapshot: unknown) => {
  lastOverlayState = snapshot;
  if (overlay && !overlay.isDestroyed()) overlay.webContents.send('friday:overlay:state', snapshot);
});
ipcMain.on('friday:overlay:command', (_e, cmd: unknown) => {
  sendToAssistant('friday:overlay:command', cmd);
});
ipcMain.on('friday:overlay:interactive', (_e, on: unknown) => {
  if (!overlay || overlay.isDestroyed()) return;
  overlay.setIgnoreMouseEvents(!on, { forward: true });
});
// The overlay is shown without taking focus, so appearing never interrupts what
// the person was doing. Typing is the exception: a text box with no keyboard is
// not a text box. It is asked for when the typed panel opens and given back when
// it closes, so the next thing typed goes where the person expects.
ipcMain.on('friday:overlay:focus', (_e, on: unknown) => {
  if (!overlay || overlay.isDestroyed()) return;
  if (!on) {
    overlay.blur();
    return;
  }
  // macOS will not hand a window the keyboard while its app is in the background,
  // so the app comes forward for this and for nothing else.
  if (process.platform === 'darwin') app.focus({ steal: true });
  overlay.focus();
});

ipcMain.handle('friday:capture-screen', async () => {
  try {
    return await captureScreen();
  } catch (err) {
    log('screen capture failed', err);
    return null;
  }
});

// The OS folder chooser. A path typed from memory is the one part of creating a
// project that a native app has no excuse for, so the app hands the web UI the
// real dialog - modal to the window, so it cannot end up behind it.
ipcMain.handle('friday:pick-folder', async (_e, opts: { title?: string; defaultPath?: string } = {}) => {
  try {
    const dialogOpts: Electron.OpenDialogOptions = {
      title: opts.title || 'Choose a folder',
      defaultPath: opts.defaultPath && fs.existsSync(opts.defaultPath) ? opts.defaultPath : app.getPath('home'),
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: 'Choose folder',
    };
    const res = win ? await dialog.showOpenDialog(win, dialogOpts) : await dialog.showOpenDialog(dialogOpts);
    return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
  } catch (err) {
    log('folder pick failed', err);
    return null;
  }
});

// ---------- lifecycle ----------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app
    .whenReady()
    .then(async () => {
      log('ready', {
        version: app.getVersion(),
        dev: isDev,
        resources: resources(),
        webDist: webDist(),
        server: serverEntry(),
      });
      app.setAppUserModelId('com.friday.workplace');
      try {
        await startServer();
        log('server healthy');
      } catch (err) {
        log('server failed', err);
        dialog.showErrorBox('Friday could not start', errMessage(err));
        app.quit();
        return;
      }
      const prefs = readPrefs();
      try {
        win = createWindow();
        if (prefs.overlay) ensureOverlay();
        buildTray();
        log('window and tray up', { overlay: prefs.overlay });
      } catch (err) {
        log('window/tray failed', err);
      }
      registerTalkHotkey(prefs.hotkey);
      if (!globalShortcut.register('CommandOrControl+Alt+Space', () => void stopHands())) {
        log('could not register the stop hotkey CommandOrControl+Alt+Space');
      }
      // The floating widget belongs at the bottom-right of the primary display
      // whatever that corner happens to be after a resolution or layout change.
      screen.on('display-metrics-changed', positionOverlay);
      screen.on('display-added', positionOverlay);
      screen.on('display-removed', positionOverlay);
      app.setLoginItemSettings({ openAtLogin: prefs.openAtLogin, args: ['--hidden'] });
      setTimeout(() => void checkForUpdates(false), 8000);
      setInterval(() => void checkForUpdates(false), 6 * 60 * 60 * 1000);
    })
    .catch(err => log('startup failed', err));
  app.on('activate', showWindow);
  app.on('window-all-closed', () => {
    /* stay in the tray */
  });
  app.on('before-quit', () => {
    quitting = true;
    log('quitting');
  });
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    talkHotkey = '';
    if (holdTimer) clearTimeout(holdTimer);
    // Agent runs are detached and reattach on the next start; only the server itself stops.
    server?.kill();
  });
}
