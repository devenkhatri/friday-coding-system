import { useEffect, useState } from 'react';
import { ChevronRight, CornerLeftUp, Folder, FolderGit2, HardDrive } from 'lucide-react';
import { api, type DirListing, type FsRoot } from '../api';
import { useUser } from '../App';
import { Button, Input, Modal, Spinner } from '../ui';

// Choosing a folder should not mean typing an absolute path from memory. The
// desktop app has the real OS dialog and uses it. A browser tab cannot open one,
// but the server is on the same machine, so it browses the machine's folders
// instead - the same choice, one click slower.

export function desktopFolderDialog():
  ((opts?: { title?: string; defaultPath?: string }) => Promise<string | null>) | null {
  return typeof window !== 'undefined' && window.friday?.pickFolder
    ? window.friday.pickFolder.bind(window.friday)
    : null;
}

// The button that sits next to a path field. The desktop app opens the OS dialog;
// a browser tab falls back to walking the server's filesystem, which is
// instance-admin only, so for anyone else the button is simply not there and the
// field stays typeable. Nobody is ever stuck, and nobody is offered a button that
// would only answer "admin access required".
export function BrowseButton({
  value,
  onPick,
  title,
  disabled,
  label = 'Browse',
}: {
  value?: string;
  onPick: (path: string) => void;
  title?: string;
  disabled?: boolean;
  label?: string;
}) {
  const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState(false);
  const user = useUser();
  const native = desktopFolderDialog();
  if (!native && user?.role !== 'owner' && user?.role !== 'admin') return null;

  const open = async () => {
    if (!native) {
      setBrowsing(true);
      return;
    }
    setBusy(true);
    try {
      const picked = await native({ title, defaultPath: value || undefined });
      if (picked) onPick(picked);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button type="button" onClick={() => void open()} disabled={disabled || busy} className="shrink-0">
        <Folder size={13} /> {busy ? 'Choosing...' : label}
      </Button>
      <FolderBrowser
        open={browsing}
        start={value}
        title={title ?? 'Choose a folder'}
        onClose={() => setBrowsing(false)}
        onPick={p => {
          onPick(p);
          setBrowsing(false);
        }}
      />
    </>
  );
}

// The in-browser fallback: one level of the machine's filesystem at a time.
// Folders that are git repositories are marked and sorted first, because in a code
// folder they are what the eye is looking for.
export function FolderBrowser({
  open,
  start,
  title,
  onClose,
  onPick,
}: {
  open: boolean;
  start?: string;
  title: string;
  onClose: () => void;
  onPick: (path: string) => void;
}) {
  const [path, setPath] = useState(start ?? '');
  const [listing, setListing] = useState<DirListing | null>(null);
  const [roots, setRoots] = useState<FsRoot[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPath(start ?? '');
    api
      .get<{ roots: FsRoot[] }>('/api/fs/roots')
      .then(r => setRoots(r.roots))
      .catch(() => setRoots([]));
  }, [open, start]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setError('');
    api
      .get<DirListing>(`/api/fs/list?path=${encodeURIComponent(path)}`)
      .then(r => {
        if (alive) {
          setListing(r);
          setPath(r.path);
        }
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, path]);

  return (
    <Modal open={open} onClose={onClose} title={title} width={560}>
      <div className="flex gap-2 mb-3">
        <Input
          value={path}
          onChange={e => setPath(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
          placeholder="Type a path, or pick below"
          className="font-mono text-[12px]"
          aria-label="Folder path"
        />
        {listing?.parent && (
          <Button type="button" onClick={() => setPath(listing.parent!)} title="Up one level" className="shrink-0">
            <CornerLeftUp size={13} />
          </Button>
        )}
      </div>

      {roots.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mb-3">
          {roots.map(r => (
            <button
              key={r.path}
              onClick={() => setPath(r.path)}
              className="inline-flex items-center gap-1.5 px-2.5 h-6.5 rounded-lg border border-bord text-[11.5px] text-muted hover:text-ink hover:border-accent/60 transition-colors"
            >
              <HardDrive size={11} /> {r.label}
            </button>
          ))}
        </div>
      )}

      <div className="h-[46vh] min-h-55 overflow-y-auto border border-bord rounded-lg bg-panel2">
        {loading && (
          <div className="py-8 flex justify-center">
            <Spinner />
          </div>
        )}
        {!loading && error && <div className="p-3.5 text-[13px] text-danger">{error}</div>}
        {!loading && !error && listing?.entries.length === 0 && (
          <div className="p-3.5 text-[13px] text-faint">
            This folder has no sub-folders. Choose it as it is, or go up a level.
          </div>
        )}
        {!loading &&
          !error &&
          listing?.entries.map(entry => (
            <button
              key={entry.path}
              onClick={() => setPath(entry.path)}
              onDoubleClick={() => onPick(entry.path)}
              className="flex items-center gap-2.5 w-full px-3.5 h-9 text-left text-[13px] text-ink hover:bg-panel transition-colors border-b border-bord/60 last:border-b-0"
            >
              {entry.is_repo ? (
                <FolderGit2 size={14} className="text-accent shrink-0" />
              ) : (
                <Folder size={14} className="text-faint shrink-0" />
              )}
              <span className="truncate flex-1">{entry.name}</span>
              {entry.is_repo && <span className="text-[11px] text-accent shrink-0">git repo</span>}
              <ChevronRight size={13} className="text-faint shrink-0" />
            </button>
          ))}
      </div>

      <div className="flex items-center gap-2 pt-3.5">
        <span className="text-[12px] text-faint truncate flex-1 font-mono">{listing?.path ?? path}</span>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={!listing?.path} onClick={() => onPick(listing!.path)}>
          Use this folder
        </Button>
      </div>
    </Modal>
  );
}
