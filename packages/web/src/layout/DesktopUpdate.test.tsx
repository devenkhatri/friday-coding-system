import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DesktopUpdate } from './DesktopUpdate';
import type { DesktopUpdateEvent } from '../assistant/desktop';

// The update dialog talks to the desktop shell through window.friday. A fake
// bridge lets the whole flow run: notes shown, one click to install, progress,
// and the token prompt a private repo needs.

function installBridge() {
  let listener: ((e: DesktopUpdateEvent) => void) | null = null;
  const bridge = {
    desktop: true as const,
    platform: 'win32',
    version: async () => '0.3.0',
    getPrefs: async () => ({ wakeWord: true, openAtLogin: false, closeToTray: true }),
    setPrefs: vi.fn(async (p: any) => ({ wakeWord: true, openAtLogin: false, closeToTray: true, ...p })),
    show: async () => {},
    checkForUpdates: vi.fn(async () => {}),
    installUpdate: vi.fn(async () => {}),
    onUpdate: (cb: (e: DesktopUpdateEvent) => void) => {
      listener = cb;
      return () => {
        listener = null;
      };
    },
    onAssistant: () => () => {},
    onPrefs: () => () => {},
  };
  (window as any).friday = bridge;
  return {
    bridge,
    emit: (e: DesktopUpdateEvent) =>
      act(() => {
        listener?.(e);
      }),
  };
}

afterEach(() => {
  cleanup();
  delete (window as any).friday;
});

describe('desktop update dialog', () => {
  it('shows the release notes and installs on one click, then shows progress', async () => {
    const user = userEvent.setup();
    const { bridge, emit } = installBridge();
    render(<DesktopUpdate />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    emit({
      type: 'available',
      version: '0.3.1',
      current: '0.3.0',
      date: '2026-08-29T00:00:00Z',
      notes: '## What changed\n- Voice assistant learns your habits',
    });
    expect(await screen.findByText('Friday 0.3.1 is available')).toBeInTheDocument();
    expect(screen.getByText('Voice assistant learns your habits')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Update to 0.3.1/ }));
    expect(bridge.installUpdate).toHaveBeenCalled();

    emit({ type: 'progress', percent: 42, bytesPerSecond: 2 * 1024 * 1024 });
    expect(await screen.findByText(/42%/)).toBeInTheDocument();
  });

  it('asks for the access token when the private repo refuses, saves it and retries', async () => {
    const user = userEvent.setup();
    const { bridge, emit } = installBridge();
    render(<DesktopUpdate />);
    emit({ type: 'error', message: 'HttpError: 404', needsToken: true });
    expect(await screen.findByText('Friday needs access to its updates')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText('github_pat_...'), 'github_pat_abc');
    await user.click(screen.getByRole('button', { name: /Save and retry/ }));
    expect(bridge.setPrefs).toHaveBeenCalledWith({ updateToken: 'github_pat_abc' });
    expect(bridge.checkForUpdates).toHaveBeenCalled();
  });

  it('stays quiet unless something needs the person', async () => {
    const { emit } = installBridge();
    render(<DesktopUpdate />);
    emit({ type: 'progress', percent: 10, bytesPerSecond: 1 });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    emit({ type: 'none', current: '0.3.0' });
    expect(await screen.findByText('Friday is up to date')).toBeInTheDocument();
  });
});
