import { useEffect, useState } from 'react';
import { Download, RefreshCw, KeyRound, CheckCircle2 } from 'lucide-react';
import type { DesktopUpdateEvent } from '../assistant/desktop';
import { Button, Input, MarkdownView, Modal, Spinner } from '../ui';

// The desktop app's update dialog: the release notes of the new version, one
// button to update, live download progress, and - on a private repo - a place
// to paste the access token the updater needs. Only mounted inside Electron.

export function DesktopUpdate() {
  const [ev, setEv] = useState<DesktopUpdateEvent | null>(null);
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!window.friday) return;
    return window.friday.onUpdate(msg => {
      setEv(msg);
      // Progress and completion update a dialog that is already open; a routine
      // "nothing new" only shows when the person asked.
      if (msg.type === 'available' || msg.type === 'error' || msg.type === 'checking' || msg.type === 'none')
        setOpen(true);
    });
  }, []);

  if (!window.friday || !open || !ev) return null;

  const install = async () => {
    setBusy(true);
    try {
      await window.friday!.installUpdate();
    } finally {
      setBusy(false);
    }
  };
  const saveToken = async () => {
    setBusy(true);
    try {
      await window.friday!.setPrefs({ updateToken: token.trim() });
      setToken('');
      await window.friday!.checkForUpdates();
    } finally {
      setBusy(false);
    }
  };
  // A refused token is worse than none: clearing it lets the anonymous check run
  // again (and say plainly that the repo is private).
  const clearToken = async () => {
    setBusy(true);
    try {
      await window.friday!.setPrefs({ updateToken: '' });
      setToken('');
      await window.friday!.checkForUpdates();
    } finally {
      setBusy(false);
    }
  };

  const title =
    ev.type === 'available'
      ? `Friday ${ev.version} is available`
      : ev.type === 'progress'
        ? 'Downloading the update'
        : ev.type === 'downloaded'
          ? 'Restarting to install'
          : ev.type === 'checking'
            ? 'Checking for updates'
            : ev.type === 'none'
              ? 'Friday is up to date'
              : ev.needsToken
                ? 'Friday needs access to its updates'
                : 'Could not check for updates';

  return (
    <Modal open onClose={() => setOpen(false)} title={title} width={560}>
      {ev.type === 'checking' && (
        <div className="flex items-center gap-2 text-[13px] text-muted py-2">
          <Spinner /> Looking for a newer release...
        </div>
      )}
      {ev.type === 'none' && (
        <div className="flex items-center gap-2 text-[13px] text-ink py-2">
          <CheckCircle2 size={16} className="text-ok" /> You are on {ev.current}, the latest release.
        </div>
      )}
      {ev.type === 'available' && (
        <div className="space-y-3">
          <div className="text-[12.5px] text-muted">
            You have {ev.current}. {ev.date ? `Released ${new Date(ev.date).toLocaleDateString()}.` : ''} Active runs
            reattach after the restart.
          </div>
          <div className="max-h-[46vh] overflow-y-auto rounded-xl border border-bord bg-panel2 px-4 py-3">
            {ev.notes.trim() ? (
              <MarkdownView text={ev.notes} mode="preview" />
            ) : (
              <div className="text-[13px] text-faint">No release notes for this version.</div>
            )}
          </div>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setOpen(false)}>Later</Button>
            <Button variant="primary" onClick={() => void install()} disabled={busy}>
              {busy ? <Spinner /> : <Download size={14} />} Update to {ev.version}
            </Button>
          </div>
        </div>
      )}
      {ev.type === 'progress' && (
        <div className="space-y-2 py-1">
          <div className="h-2 rounded-full bg-bord2 overflow-hidden">
            <div className="h-full bg-accent transition-[width]" style={{ width: `${ev.percent}%` }} />
          </div>
          <div className="text-[12.5px] text-muted">
            {ev.percent}% · {(ev.bytesPerSecond / 1024 / 1024).toFixed(1)} MB/s. Friday restarts by itself when this
            finishes.
          </div>
        </div>
      )}
      {ev.type === 'downloaded' && (
        <div className="flex items-center gap-2 text-[13px] text-ink py-2">
          <RefreshCw size={16} className="text-accent animate-spin" /> Installing {ev.version}...
        </div>
      )}
      {ev.type === 'error' && (
        <div className="space-y-3">
          {ev.needsToken ? (
            <>
              <div className="text-[13px] text-ink leading-relaxed">
                {ev.hasToken ? (
                  <>
                    GitHub refused the saved token. Paste a new one, or clear it and try again: a fine-grained personal
                    access token for <b>jwalkoshti21/friday</b> with read-only <b>Contents</b> permission.
                  </>
                ) : (
                  <>
                    Friday's releases live in a private GitHub repository, so this install needs a token that can read
                    them: a fine-grained personal access token for <b>jwalkoshti21/friday</b> with read-only{' '}
                    <b>Contents</b> permission. It stays on this machine and is only sent to GitHub.
                  </>
                )}
              </div>
              <div className="flex gap-2">
                <Input
                  value={token}
                  onChange={e => setToken(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && token.trim()) void saveToken();
                  }}
                  placeholder="github_pat_..."
                  type="password"
                  className="flex-1"
                  autoFocus
                />
                <Button variant="primary" onClick={() => void saveToken()} disabled={busy || !token.trim()}>
                  {busy ? <Spinner /> : <KeyRound size={14} />} Save and retry
                </Button>
              </div>
              <div className="text-[12px] text-faint break-words">GitHub said: {ev.message}</div>
            </>
          ) : (
            <div className="text-[13px] text-danger break-words">{ev.message}</div>
          )}
          <div className="flex justify-end gap-2">
            {ev.needsToken && ev.hasToken && (
              <Button onClick={() => void clearToken()} disabled={busy}>
                Clear saved token
              </Button>
            )}
            <Button onClick={() => setOpen(false)}>Close</Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
