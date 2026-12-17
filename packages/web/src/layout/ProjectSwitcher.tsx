import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { Check, ChevronDown, LayoutGrid, Plus } from 'lucide-react';
import { useDashboardData } from './AppShell';

// The project's name in the header, set in the display face, and a menu to jump
// to another project on the same page (board to board, memory to memory).
export function ProjectSwitcher({ projectId, name }: { projectId: number; name: string }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const { data } = useDashboardData();
  const page = location.pathname.split('/')[3] || 'board';

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !menuRef.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        onClick={() => {
          const r = ref.current?.getBoundingClientRect();
          if (r) setPos({ left: r.left, top: r.bottom + 6 });
          setOpen(v => !v);
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        className="group inline-flex items-center gap-1.5 h-8 pl-1 pr-2 rounded-lg hover:bg-panel2 transition-colors max-w-56"
        title="Switch project"
      >
        <span className="font-display text-[16px] max-lg:text-[15px] font-bold text-ink-strong tracking-tight truncate">
          {name}
        </span>
        <ChevronDown
          size={14}
          className="text-faint group-hover:text-muted shrink-0 transition-transform group-aria-expanded:rotate-180"
        />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={{ left: pos.left, top: pos.top }}
            className="fixed w-64 z-[80] rounded-xl border border-bord bg-panel shadow-[var(--shadow)] py-1.5 overflow-hidden"
          >
            <div className="px-3 pt-1 pb-1.5 text-[11px] font-semibold uppercase tracking-wide text-faint">
              Projects
            </div>
            {(data?.projects ?? []).map(p => (
              <button
                key={p.id}
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  if (p.id !== projectId) navigate(`/projects/${p.id}/${page}`);
                }}
                className={`flex items-center gap-2 w-full px-3 h-9 text-left text-[13px] transition-colors ${p.id === projectId ? 'text-accent bg-accent-soft' : 'text-ink hover:bg-panel2'}`}
              >
                <span className="truncate flex-1">{p.name}</span>
                {(p.counts.running ?? 0) > 0 && (
                  <span className="inline-block size-1.5 rounded-full bg-ember" title="a run is active" />
                )}
                {p.id === projectId && <Check size={13} className="shrink-0" />}
              </button>
            ))}
            <div className="border-t border-bord mt-1.5 pt-1.5">
              <button
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  navigate('/');
                }}
                className="flex items-center gap-2 w-full px-3 h-9 text-left text-[13px] text-muted hover:bg-panel2 hover:text-ink transition-colors"
              >
                <LayoutGrid size={13} /> All projects
              </button>
              <button
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  navigate('/');
                }}
                className="flex items-center gap-2 w-full px-3 h-9 text-left text-[13px] text-muted hover:bg-panel2 hover:text-ink transition-colors"
              >
                <Plus size={13} /> New project
              </button>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
