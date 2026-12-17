import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import VoiceAssistant from './VoiceAssistant';
import type { DesktopPrefs } from '../../assistant/desktop';

// The two ways of reaching the assistant with no window in front of you, as a
// person changes them: the shortcut is recorded by pressing it, and the wake word
// is typed. Both save straight to the shell - there is no server in this card.

const PREFS: DesktopPrefs = {
  wakeWord: true,
  wakeWordPhrase: 'Hey Friday',
  hotkey: 'CommandOrControl+Shift+Space',
  pushToTalk: true,
  overlay: true,
  openAtLogin: false,
  closeToTray: true,
};

function stubShell(opts: { prefs?: Partial<DesktopPrefs>; taken?: string[]; platform?: string } = {}) {
  const saved: Partial<DesktopPrefs>[] = [];
  let prefs: DesktopPrefs = { ...PREFS, ...opts.prefs };
  const bridge = {
    desktop: true as const,
    platform: opts.platform ?? 'win32',
    version: vi.fn(() => Promise.resolve('1.0.0')),
    getPrefs: vi.fn(() => Promise.resolve(prefs)),
    setPrefs: vi.fn((patch: Partial<DesktopPrefs>) => {
      saved.push(patch);
      prefs = { ...prefs, ...patch };
      return Promise.resolve(prefs);
    }),
    hotkeyAvailable: vi.fn((accelerator: string) => Promise.resolve(!(opts.taken ?? []).includes(accelerator))),
    show: vi.fn(() => Promise.resolve()),
    checkForUpdates: vi.fn(() => Promise.resolve()),
    installUpdate: vi.fn(() => Promise.resolve()),
    onUpdate: vi.fn(() => () => {}),
    onAssistant: vi.fn(() => () => {}),
    onPrefs: vi.fn(() => () => {}),
  };
  vi.stubGlobal('friday', bridge);
  return { bridge, saved };
}

const shortcutButton = () => screen.findByRole('button', { name: 'Change the talk shortcut' });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Settings > Personal > Voice assistant', () => {
  it('shows the saved shortcut the way a person reads it', async () => {
    stubShell();
    render(<VoiceAssistant />);
    expect(await shortcutButton()).toHaveTextContent('Ctrl + Shift + Space');
  });

  it('records a new shortcut from the keys pressed', async () => {
    const user = userEvent.setup();
    const { saved } = stubShell();
    render(<VoiceAssistant />);

    await user.click(await shortcutButton());
    expect(screen.getByText(/Press the keys/)).toBeInTheDocument();
    await user.keyboard('{Control>}{Alt>}j{/Alt}{/Control}');

    await waitFor(() => expect(saved).toEqual([{ hotkey: 'Control+Alt+J' }]));
    expect(await shortcutButton()).toHaveTextContent('Ctrl + Alt + J');
  });

  it('refuses a combination this machine has already given away', async () => {
    const user = userEvent.setup();
    const { bridge, saved } = stubShell({ taken: ['Control+Alt+J'] });
    render(<VoiceAssistant />);

    await user.click(await shortcutButton());
    await user.keyboard('{Control>}{Alt>}j{/Alt}{/Control}');

    // Asked, refused, nothing saved: the shortcut on screen is still the old one.
    await waitFor(() => expect(bridge.hotkeyAvailable).toHaveBeenCalledWith('Control+Alt+J'));
    expect(saved).toEqual([]);
    expect(await shortcutButton()).toHaveTextContent('Ctrl + Shift + Space');
  });

  it('keeps waiting while only modifiers are down, and Esc keeps the old one', async () => {
    const user = userEvent.setup();
    const { saved } = stubShell();
    render(<VoiceAssistant />);

    await user.click(await shortcutButton());
    await user.keyboard('{Control>}{/Control}');
    expect(screen.getByText(/Press the keys/)).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByText(/Press the keys/)).not.toBeInTheDocument();
    expect(saved).toEqual([]);
  });

  it('puts the shortcut back to the default', async () => {
    const user = userEvent.setup();
    const { saved } = stubShell({ prefs: { hotkey: 'Control+Alt+J' } });
    render(<VoiceAssistant />);

    expect(await shortcutButton()).toHaveTextContent('Ctrl + Alt + J');
    await user.click(screen.getByRole('button', { name: 'Reset' }));

    await waitFor(() => expect(saved).toEqual([{ hotkey: 'CommandOrControl+Shift+Space' }]));
  });

  it('switches between holding the shortcut and pressing it twice', async () => {
    const user = userEvent.setup();
    const { saved } = stubShell();
    render(<VoiceAssistant />);

    const select = await screen.findByRole('combobox', { name: 'What the shortcut does' });
    expect(select).toHaveTextContent('Hold to talk, let go to send');
    await user.click(select);
    await user.click(await screen.findByRole('option', { name: 'Press once to start, again to stop' }));

    await waitFor(() => expect(saved).toEqual([{ pushToTalk: false }]));
  });

  // A held shortcut can only be read as held where the OS repeats it. Offering the
  // mode where it cannot work would cut the person off a second after they start,
  // so the choice is not there and the one thing it can do is said plainly.
  it('does not offer holding the shortcut where the system cannot report a release', async () => {
    stubShell({ platform: 'darwin', prefs: { pushToTalk: true } });
    render(<VoiceAssistant />);

    const select = await screen.findByRole('combobox', { name: 'What the shortcut does' });
    expect(select).toBeDisabled();
    expect(select).toHaveTextContent('Press once to start, again to stop');
    expect(screen.queryByText(/Hold to talk/)).not.toBeInTheDocument();
    expect(screen.getByText(/never reports a global shortcut being let go/)).toBeInTheDocument();
    // And the shortcut still reads in that system's own key names.
    expect(await shortcutButton()).toHaveTextContent('Cmd + Shift + Space');
  });

  it('saves a wake word of your own', async () => {
    const user = userEvent.setup();
    const { saved } = stubShell();
    render(<VoiceAssistant />);

    const phrase = await screen.findByLabelText('Wake word phrase');
    const save = screen.getByRole('button', { name: 'Save phrase' });
    expect(save).toBeDisabled();

    await user.clear(phrase);
    await user.type(phrase, 'Okay Computer');
    expect(save).toBeEnabled();
    await user.click(save);

    await waitFor(() => expect(saved).toEqual([{ wakeWordPhrase: 'Okay Computer' }]));
  });

  it('leaves the phrase alone while the wake word is switched off', async () => {
    const user = userEvent.setup();
    const { saved } = stubShell({ prefs: { wakeWord: false } });
    render(<VoiceAssistant />);

    expect(await screen.findByLabelText('Wake word phrase')).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /Listen for it/ }));

    await waitFor(() => expect(saved).toEqual([{ wakeWord: true }]));
    await waitFor(() => expect(screen.getByLabelText('Wake word phrase')).toBeEnabled());
  });

  it('moves the widget back into the window', async () => {
    const user = userEvent.setup();
    const { saved } = stubShell();
    render(<VoiceAssistant />);

    const select = await screen.findByRole('combobox', { name: 'Where the widget lives' });
    expect(select).toHaveTextContent('Floating over every app, bottom right');
    await user.click(select);
    await user.click(await screen.findByRole('option', { name: "Inside Friday's window only" }));

    await waitFor(() => expect(saved).toEqual([{ overlay: false }]));
  });
});
