import { useEffect, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { Button } from '../../../ui';
import type { SayMode } from '../../../api';

// One rare choice from the box's menu. Everything the box can do that Send does
// not already do lives here, named for what it does rather than for the
// mechanism behind it (docs/task-page-plan.md, "The box"). A `confirmMessage`
// makes the item confirm first - only the two that cost something carry one.
export interface ComposerMenuItem {
  mode: SayMode;
  label: string;
  confirmMessage?: string;
  // Listed but unavailable right now; `title` says why on hover.
  disabled?: boolean;
  title?: string;
  danger?: boolean;
}

// The menu the box hangs off its ⋯ button. It closes on an outside press and on
// Escape, which is swallowed so the task dialog behind it stays open - the same
// shape the header's menu uses.
export function ComposerMenu({
  items,
  hasText,
  disabled,
  onPick,
}: {
  items: ComposerMenuItem[];
  hasText: boolean;
  disabled: boolean;
  onPick: (item: ComposerMenuItem) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPress = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    // Capturing, on window: Radix's dialog listens for Escape on the document,
    // also capturing, so this has to see the key first to close only the menu.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('mousedown', onPress);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onPress);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative shrink-0">
      <Button
        variant="ghost"
        className="px-2"
        aria-label="More ways to say this"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(o => !o)}
      >
        <MoreHorizontal size={15} />
      </Button>
      {open && (
        <div
          role="menu"
          className="absolute bottom-10 right-0 z-30 w-72 bg-panel border border-bord rounded-xl shadow-[var(--shadow)] p-1.5 fade-in"
        >
          {items.map(item => (
            <button
              key={item.mode}
              role="menuitem"
              title={item.title}
              // Nothing here sends an empty box: every item sends whatever is
              // typed, just by another route than Send.
              disabled={item.disabled || !hasText}
              onClick={() => {
                setOpen(false);
                onPick(item);
              }}
              // Kept hoverable while disabled, unlike the buttons elsewhere, so
              // the title still explains why an item cannot be picked.
              className={`flex items-center gap-2 w-full px-2 h-8 rounded-lg text-left text-[12.5px] font-medium transition-colors disabled:opacity-45 ${
                item.danger ? 'text-danger hover:bg-danger-soft' : 'text-ink hover:bg-panel2'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
