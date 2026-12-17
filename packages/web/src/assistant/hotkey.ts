// Turning a key press into the accelerator string Electron's globalShortcut
// wants, and back into something a person can read. Separate from the settings
// field that uses it because this is where every awkward case lives: the key
// names the browser and Electron disagree about, and the combinations that must
// be refused because registering them globally would break ordinary typing
// everywhere on the machine.

export const DEFAULT_HOTKEY = 'CommandOrControl+Shift+Space';

// Whether holding the shortcut to talk is possible at all on this machine. The
// release is read from the OS repeating the accelerator while the keys are held
// (see the shell's onHotkeyFired): Windows and X11 do, but a macOS hot key fires
// once per press and never again, so there is nothing to read and the shortcut
// toggles instead. `HOLD_SUPPORTED` in packages/desktop/src/main.ts is what
// actually decides - it cannot be imported from here, since the desktop app ships
// a bundle of this build rather than its source - and this is so Settings never
// offers a mode the machine would quietly ignore.
export const holdToTalkSupported = (platform: string): boolean => platform !== 'darwin';

// Browser KeyboardEvent.key names that Electron spells differently.
const KEY_NAMES: Record<string, string> = {
  ' ': 'Space',
  spacebar: 'Space',
  arrowup: 'Up',
  arrowdown: 'Down',
  arrowleft: 'Left',
  arrowright: 'Right',
  enter: 'Return',
  escape: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  tab: 'Tab',
  '+': 'Plus',
};

const MODIFIER_KEYS = new Set(['Control', 'Alt', 'AltGraph', 'Shift', 'Meta', 'OS', 'CapsLock', 'Dead']);

const isFunctionKey = (key: string): boolean => /^F([1-9]|1[0-9]|2[0-4])$/.test(key);

// The key itself, as Electron names it. Null for anything it has no name for.
function keyName(key: string): string | null {
  const named = KEY_NAMES[key.toLowerCase()] ?? KEY_NAMES[key];
  if (named) return named;
  if (/^[a-z]$/i.test(key)) return key.toUpperCase();
  if (/^[0-9]$/.test(key)) return key;
  if (isFunctionKey(key)) return key;
  // A single printable character Electron takes literally (-, =, [, ], ; and so on).
  return key.length === 1 ? key : null;
}

// What the person just pressed, as an accelerator - or null when it is not one
// Friday will take. A combination with no modifier is refused on purpose: a
// global shortcut on a bare letter would swallow that letter in every other app
// on the machine. Function keys are the exception, since they type nothing.
export function acceleratorFromEvent(e: {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null;
  const key = keyName(e.key);
  if (!key) return null;
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Control');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Super');
  // Shift alone changes which character was typed rather than adding anything to
  // hold, so it is not a modifier a shortcut can stand on by itself.
  const realModifier = e.ctrlKey || e.altKey || e.metaKey;
  if (!realModifier && !isFunctionKey(key)) return null;
  return [...parts, key].join('+');
}

// The same accelerator as a person reads it: "Ctrl + Shift + Space".
export function hotkeyLabel(accelerator: string, platform = ''): string {
  const mac = platform === 'darwin';
  const names: Record<string, string> = {
    CommandOrControl: mac ? 'Cmd' : 'Ctrl',
    CmdOrCtrl: mac ? 'Cmd' : 'Ctrl',
    Control: 'Ctrl',
    Command: 'Cmd',
    Cmd: 'Cmd',
    Super: mac ? 'Cmd' : 'Win',
    Meta: mac ? 'Cmd' : 'Win',
    Return: 'Enter',
  };
  return accelerator
    .split('+')
    .map(p => names[p] ?? p)
    .join(' + ');
}
