// The voice assistant as a floating overlay (task #146).
//
// On the desktop the widget is its own transparent, always-on-top window: it loads
// this same bundle at /overlay and draws the ordinary assistant panel from a copy of
// the workspace's assistant, posting every press back as a command
// (packages/web/src/assistant/overlayBridge.ts). Two things make that window a
// window - transparency and always-on-top - and they are Electron configuration a
// browser cannot have. Everything else about it is product code, and this flow
// drives all of it: two pages, the shell's relay between them, and the real
// /overlay route in a real browser.
//
// The relay below is the only thing standing in for the shell. It is twenty lines of
// Electron plumbing (ipcMain.on('friday:overlay:state') and friends in
// packages/desktop/src/main.ts) replaced by a BroadcastChannel, including the way
// the shell replays its last snapshot to an overlay that starts after the workspace.
// Nothing the product does is stubbed.

// What this machine is set to, deliberately not the defaults, so every label on
// screen has to have come from the preferences rather than from a literal.
const PREFS = {
  wakeWord: true,
  wakeWordPhrase: 'Okay Computer',
  hotkey: 'Control+Alt+J',
  pushToTalk: true,
  overlay: true,
  openAtLogin: false,
  closeToTray: true,
};

// The owner of the scratch instance this stage was given. Friday's own environment
// wins when it sets one, so a run with real credentials uses those instead.
const USER = process.env.FRIDAY_APP_USER || 'verify@friday.local';
const PASSWORD = process.env.FRIDAY_APP_PASSWORD || 'overlay-verify-146';
const NAME = 'Overlay Verifier';

function installShell(prefs) {
  // Runs before every document in the context; about:blank has no storage and no
  // app in it, so there is nothing to stand in for there.
  if (!location.protocol.startsWith('http')) return;
  // This machine has no microphone - a headless browser never has one - so the app
  // is told the truth rather than left to ask for a device that will be refused.
  // The wake word is still a preference with a phrase; it simply has no ear here,
  // which is also why clicking the orb opens the typed panel rather than the voice
  // HUD. Nothing about the overlay depends on the microphone.
  Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true });
  const STATE = 'friday.verify.lastOverlayState';
  const SAVED = 'friday.verify.prefs';
  const channel = new BroadcastChannel('friday.verify');
  const seen = { commands: [], interactive: [], focused: [], published: 0, shown: 0, ready: false };
  window.__shell = seen;

  const read = () => {
    try {
      return { ...prefs, ...JSON.parse(localStorage.getItem(SAVED) ?? '{}') };
    } catch {
      return prefs;
    }
  };
  const on = (type, cb) => {
    const handler = e => {
      if (e.data && e.data.t === type) cb(e.data.v);
    };
    channel.addEventListener('message', handler);
    return () => channel.removeEventListener('message', handler);
  };
  // A BroadcastChannel never delivers to the context that posted, but the shell does
  // send a preference change to the very window that asked for it (writePrefs ->
  // sendToPage('friday:prefs')), which is how the workspace learns the widget has
  // just been moved back into it. So this end has to be told as well.
  const here = new Set();

  window.friday = {
    desktop: true,
    platform: 'win32',
    // How the page knows which of the shell's two windows it is.
    overlay: location.pathname === '/overlay',
    version: () => Promise.resolve('0.0.0-verify'),
    getPrefs: () => Promise.resolve(read()),
    setPrefs: patch => {
      const next = { ...read(), ...patch };
      try {
        localStorage.setItem(SAVED, JSON.stringify(next));
      } catch {
        /* no storage is not this flow's problem */
      }
      channel.postMessage({ t: 'prefs', v: next });
      here.forEach(cb => cb(next));
      return Promise.resolve(next);
    },
    show: () => {
      seen.shown++;
      return Promise.resolve();
    },
    checkForUpdates: () => Promise.resolve(),
    installUpdate: () => Promise.resolve(),
    hotkeyAvailable: () => Promise.resolve(true),
    ready: () => {
      seen.ready = true;
    },
    publishOverlayState: state => {
      seen.published++;
      try {
        localStorage.setItem(STATE, JSON.stringify(state));
      } catch {
        /* see above */
      }
      channel.postMessage({ t: 'state', v: state });
    },
    onOverlayState: cb => {
      // The shell hands a freshly opened overlay whatever the workspace published
      // last, so the widget is never blank waiting for the next change.
      try {
        const last = localStorage.getItem(STATE);
        if (last) cb(JSON.parse(last));
      } catch {
        /* see above */
      }
      return on('state', cb);
    },
    sendOverlayCommand: command => {
      seen.commands.push(command);
      channel.postMessage({ t: 'command', v: command });
    },
    onOverlayCommand: cb => on('command', cb),
    setOverlayInteractive: value => seen.interactive.push(value),
    setOverlayFocused: value => seen.focused.push(value),
    onUpdate: () => () => {},
    onAssistant: cb => on('assistant', cb),
    onPrefs: cb => {
      here.add(cb);
      const off = on('prefs', cb);
      return () => {
        here.delete(cb);
        off();
      };
    },
  };
}

const ORB = { role: 'button', name: 'Open Friday assistant' };

export default async ({ flow }) =>
  flow('The voice assistant as a floating overlay', async ({ page, step, context }) => {
    await context.addInitScript(installShell, PREFS);

    await step('Sign in to the workspace', async () => {
      await page.goto('/');
      const setup = page.getByRole('button', { name: 'Create workspace' });
      const signIn = page.getByRole('button', { name: 'Sign in' });
      await Promise.race([setup.waitFor(), signIn.waitFor()]);
      if (await setup.isVisible()) {
        await page.getByPlaceholder('Ada Lovelace').fill(NAME);
        await page.getByPlaceholder('you@company.com').fill(USER);
        await page.locator('input[type="password"]').fill(PASSWORD);
        await setup.click();
      } else {
        await page.getByPlaceholder('you@company.com').fill(USER);
        await page.getByPlaceholder('********').fill(PASSWORD);
        await signIn.click();
      }
      // A fresh workspace opens on the machine checklist before the board.
      const onwards = page.getByRole('button', { name: 'Go to Friday' });
      await Promise.race([onwards.waitFor(), page.getByRole('navigation').first().waitFor()]);
      if (await onwards.isVisible()) await onwards.click();
      await page.getByRole('navigation').first().waitFor();
    });

    await step('The workspace has no orb in it: the widget is its own window now', async () => {
      if (await page.getByRole(ORB.role, { name: ORB.name }).count()) {
        throw new Error('the in-app orb is still drawn while the floating overlay owns the widget');
      }
    });

    await step('Settings names this machine’s shortcut and wake word', async () => {
      await page.goto('/settings/personal');
      await page.getByRole('heading', { name: 'Voice assistant' }).waitFor();
      await page.getByRole('button', { name: 'Change the talk shortcut' }).getByText('Ctrl + Alt + J').waitFor();
      await page
        .getByRole('combobox', { name: 'What the shortcut does' })
        .getByText('Hold to talk, let go to send')
        .waitFor();
      await page.getByLabel('Wake word phrase').waitFor();
      if ((await page.getByLabel('Wake word phrase').inputValue()) !== PREFS.wakeWordPhrase) {
        throw new Error('the wake word field does not show the phrase this machine is set to');
      }
    });

    await step('Change the wake word to "Hello Jarvis" and save it', async () => {
      await page.getByLabel('Wake word phrase').fill('Hello Jarvis');
      await page.getByRole('button', { name: 'Save phrase' }).click();
      await page.getByText('Wake word saved').waitFor();
    });

    // From here the workspace runs in a page of its own, the way the shell keeps the
    // window that owns the microphone and the conversation behind the widget.
    const workspace = await context.newPage();
    await workspace.goto('/');
    await workspace.getByRole('navigation').first().waitFor();

    await step('The floating widget draws itself from the workspace', async () => {
      await page.goto('/overlay');
      // The window the shell makes is transparent; this is the page saying so.
      await page.locator('html.overlay-window').waitFor();
      await page.getByRole(ORB.role, { name: ORB.name }).waitFor();
      if (await page.getByRole('navigation').count()) {
        throw new Error('the overlay page is rendering the workspace, not just the widget');
      }
    });

    await step('Opening it in the overlay goes through the workspace and back', async () => {
      // Every press here is posted to the workspace, which owns the conversation;
      // the panel appears only because the answer came back as a new snapshot.
      await page.getByRole(ORB.role, { name: ORB.name }).click();
      await page.getByRole('dialog', { name: 'Friday assistant' }).waitFor();
      await page.getByPlaceholder('Type what you want done').waitFor();
    });

    await step('It names the wake word that was just saved, not the one it shipped with', async () => {
      await page.getByText('"Hello Jarvis"').waitFor();
      if (await page.getByText('"Okay Computer"').count()) {
        throw new Error('the widget still names the old wake word');
      }
      if (await page.getByText('"Hey Friday"').count()) {
        throw new Error('the widget names the wake word it shipped with rather than the configured one');
      }
    });

    await step('A dropdown in the floating panel opens and can be picked from', async () => {
      const model = page.getByRole('combobox', { name: 'Voice model' });
      await model.click();
      await page.getByRole('option', { name: 'English, accurate' }).click();
      // The overlay holds no state of its own, so the trigger can only read this
      // because the workspace applied the choice and published it back.
      await model.getByText('English, accurate').waitFor();
    });

    await step('Closing it in the overlay ends the conversation in the workspace', async () => {
      await page.getByRole('button', { name: 'Close (Esc)' }).click();
      await page.getByRole(ORB.role, { name: ORB.name }).waitFor();
      if (await page.getByRole('dialog', { name: 'Friday assistant' }).count()) {
        throw new Error('the panel is still open after it was closed in the overlay');
      }
    });

    await workspace.close();

    await step('Settings puts the widget back inside the window', async () => {
      await page.goto('/settings/personal');
      const where = page.getByRole('combobox', { name: 'Where the widget lives' });
      await where.click();
      await page.getByRole('option', { name: "Inside Friday's window only" }).click();
      // The orb is back in the workspace, which is what this switch is for.
      await page.getByRole(ORB.role, { name: ORB.name }).waitFor();
    });
  });
