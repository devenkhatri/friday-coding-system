import { describe, it, expect } from 'vitest';
import { DEFAULT_HOTKEY, acceleratorFromEvent, holdToTalkSupported, hotkeyLabel } from './hotkey';

const press = (key: string, mods: Partial<Record<'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey', boolean>> = {}) =>
  acceleratorFromEvent({ key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods });

describe('acceleratorFromEvent', () => {
  it('names the keys the way Electron does', () => {
    expect(press(' ', { ctrlKey: true, shiftKey: true })).toBe('Control+Shift+Space');
    expect(press('j', { ctrlKey: true, altKey: true })).toBe('Control+Alt+J');
    expect(press('ArrowUp', { metaKey: true })).toBe('Super+Up');
    expect(press('Enter', { ctrlKey: true })).toBe('Control+Return');
    expect(press('1', { altKey: true })).toBe('Alt+1');
    expect(press('-', { ctrlKey: true })).toBe('Control+-');
  });
  it('puts the modifiers in one order whichever way they were held', () => {
    expect(press('k', { metaKey: true, altKey: true, ctrlKey: true, shiftKey: true })).toBe(
      'Control+Alt+Shift+Super+K',
    );
  });
  it('refuses a combination with nothing to hold, which would swallow that key everywhere', () => {
    expect(press('k')).toBeNull();
    expect(press('k', { shiftKey: true })).toBeNull();
    expect(press(' ')).toBeNull();
  });
  it('takes a function key on its own, since it types nothing', () => {
    expect(press('F9')).toBe('F9');
    expect(press('F12', { shiftKey: true })).toBe('Shift+F12');
  });
  it('waits while only modifiers are down', () => {
    expect(press('Control', { ctrlKey: true })).toBeNull();
    expect(press('Shift', { shiftKey: true })).toBeNull();
    expect(press('Meta', { metaKey: true })).toBeNull();
  });
  it('refuses a key it has no Electron name for', () => {
    expect(press('AudioVolumeUp', { ctrlKey: true })).toBeNull();
  });
});

describe('hotkeyLabel', () => {
  it('reads the default as a person would', () => {
    expect(hotkeyLabel(DEFAULT_HOTKEY)).toBe('Ctrl + Shift + Space');
    expect(hotkeyLabel(DEFAULT_HOTKEY, 'darwin')).toBe('Cmd + Shift + Space');
  });
  it('spells the platform keys per platform', () => {
    expect(hotkeyLabel('Control+Super+Return')).toBe('Ctrl + Win + Enter');
    expect(hotkeyLabel('Control+Super+Return', 'darwin')).toBe('Ctrl + Cmd + Enter');
  });
});

// Holding the shortcut is read from the OS repeating the accelerator while the keys
// are down. A macOS hot key fires once per press and never again, so there is no
// release to read there - offering the mode anyway would cut the person off a
// second after they started talking.
describe('holdToTalkSupported', () => {
  it('is true where the OS repeats a held hot key', () => {
    expect(holdToTalkSupported('win32')).toBe(true);
    expect(holdToTalkSupported('linux')).toBe(true);
  });
  it('is false on macOS', () => {
    expect(holdToTalkSupported('darwin')).toBe(false);
  });
});
