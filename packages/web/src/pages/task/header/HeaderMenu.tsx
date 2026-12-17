import { useEffect, useRef, useState } from 'react';
import { MoreHorizontal, Ban, Play, CornerUpLeft, Trash2, Clapperboard } from 'lucide-react';
import { Button } from '../../../ui';
import { ExportTaskButton } from '../../../components/Portability';
import type { HeaderState } from './state';

function MenuItem({
  children,
  onClick,
  danger = false,
}: {
  children: React.ReactNode;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      role="menuitem"
      onClick={onClick}
      className={`flex items-center gap-2 w-full px-2 h-8 rounded-lg text-[12.5px] font-medium transition-colors hover:bg-panel2 ${
        danger ? 'text-danger' : 'text-ink'
      }`}
    >
      {children}
    </button>
  );
}

// The rare choices, one press away. A plain button and an absolutely positioned
// list, the same shape as the rail's labels popover: it closes on an outside
// press and on Escape, which is swallowed so the dialog behind stays open.
export function HeaderMenu({
  state,
  isUmbrella,
  onStop,
  onSendBack,
  onRunAgain,
  onGenerateEvidence,
  taskId,
  taskTitle,
  onDelete,
  deleteBlocked = null,
}: {
  state: HeaderState;
  // An umbrella never runs itself, so the two items below that would start or
  // stop a run (Stop, Run again) are hidden here the same way the header's own
  // primary action hides them.
  isUmbrella: boolean;
  onStop: () => void;
  onSendBack: () => void;
  onRunAgain: () => void;
  // The Evidence tab's own bar is where this normally lives; it is here too so
  // asking a finished task for proof does not mean knowing which tab holds it.
  onGenerateEvidence: () => void;
  taskId: number;
  taskTitle: string;
  onDelete?: () => Promise<void>;
  // Why deleting is not possible right now (a run is active); shown instead of the action.
  deleteBlocked?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = () => {
      setOpen(false);
      setConfirming(false);
    };
    const onPress = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    // Capturing, on window: Radix's dialog listens for Escape on the document,
    // also capturing, so this has to see the key first to close only the menu.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      close();
    };
    document.addEventListener('mousedown', onPress);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onPress);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const pick = (fn: () => void) => () => {
    setOpen(false);
    setConfirming(false);
    fn();
  };
  // Deleting is offered where it is harmless: a task nobody has started, or one
  // that was stopped and never picked up again.
  const canDelete = !!onDelete && (state.id === 'notStarted' || state.id === 'stopped');

  return (
    <div ref={ref} className="relative shrink-0 mt-0.5">
      <Button variant="ghost" size="sm" onClick={() => setOpen(o => !o)} aria-label="Task actions" aria-expanded={open}>
        <MoreHorizontal size={16} />
      </Button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-9 z-40 w-56 bg-panel border border-bord rounded-xl shadow-[var(--shadow)] p-1.5 fade-in"
        >
          {confirming ? (
            <div className="p-1.5 space-y-2">
              <p className="text-[12px] text-ink">Delete this task? This cannot be undone.</p>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="danger"
                  disabled={deleting}
                  onClick={() =>
                    void (async () => {
                      setDeleting(true);
                      await onDelete?.();
                      setDeleting(false);
                    })()
                  }
                >
                  {deleting ? 'Deleting...' : 'Confirm delete'}
                </Button>
                <Button size="sm" disabled={deleting} onClick={() => setConfirming(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <>
              {!isUmbrella && state.id === 'needsYou' && (
                <MenuItem onClick={pick(onStop)}>
                  <Ban size={13} /> Stop
                </MenuItem>
              )}
              {state.id === 'review' && (
                <MenuItem onClick={pick(onSendBack)}>
                  <CornerUpLeft size={13} /> Send back
                </MenuItem>
              )}
              {!isUmbrella && state.id === 'done' && (
                <>
                  <MenuItem onClick={pick(onGenerateEvidence)}>
                    <Clapperboard size={13} /> Generate evidence
                  </MenuItem>
                  <MenuItem onClick={pick(onRunAgain)}>
                    <Play size={13} /> Run again
                  </MenuItem>
                </>
              )}
              {/* The export button is the one this page has always used; the
                  wrapper only makes it sit like the rows above it. */}
              <div className="[&>button]:w-full [&>button]:h-8 [&>button]:justify-start [&>button]:gap-2 [&>button]:bg-transparent [&>button]:border-0 [&>button]:px-2 [&>button]:text-[12.5px] [&>button]:font-medium [&>button]:text-ink [&>button:hover]:bg-panel2">
                <ExportTaskButton taskId={taskId} title={taskTitle} />
              </div>
              {canDelete && !deleteBlocked && (
                <MenuItem danger onClick={() => setConfirming(true)}>
                  <Trash2 size={13} /> Delete task
                </MenuItem>
              )}
              {canDelete && deleteBlocked && (
                <div className="px-2 py-1.5">
                  <button
                    role="menuitem"
                    disabled
                    title={deleteBlocked}
                    className="flex items-center gap-2 w-full h-6 text-[12.5px] font-medium text-faint cursor-not-allowed"
                  >
                    <Trash2 size={13} /> Delete task
                  </button>
                  <p className="text-[11.5px] leading-snug text-muted">{deleteBlocked}</p>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
