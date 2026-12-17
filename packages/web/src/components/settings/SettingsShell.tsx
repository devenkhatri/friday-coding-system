import { useEffect, type ReactNode } from 'react';
import { NavLink } from 'react-router-dom';
import { Button } from '../../ui';

// The frame both settings pages share: a title, a rail of tabs that are real
// routes (so a tab is linkable and the browser back button works), the tab's
// content, and a bar that appears while the tab holds unsaved changes.
//
// On a desktop width the rail sits to the left of the content; below the lg
// breakpoint it becomes a horizontal strip above it, the same move ProjectShell
// makes with its header nav.

export interface SettingsTab {
  id: string;
  label: string;
  icon: ReactNode;
}

const tabCls = ({ isActive }: { isActive: boolean }) =>
  `flex items-center gap-2 px-2.5 h-8.5 rounded-lg text-[13px] font-medium transition-colors shrink-0 whitespace-nowrap ${
    isActive ? 'bg-accent-soft text-accent' : 'text-muted hover:text-ink hover:bg-panel2'
  }`;

export function SettingsShell({
  title,
  tabs,
  basePath,
  dirty = false,
  children,
}: {
  title: string;
  tabs: SettingsTab[];
  // The route the tab ids hang off: '/settings' or '/projects/7/settings'.
  basePath: string;
  // While true, leaving through the rail asks first and closing the tab warns.
  dirty?: boolean;
  children: ReactNode;
}) {
  useLeaveWarning(dirty);
  const guard = (e: React.MouseEvent) => {
    if (dirty && !window.confirm('Discard unsaved changes?')) e.preventDefault();
  };
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-[1080px] mx-auto px-6 py-6 max-lg:px-4 max-lg:py-4">
        <h1 className="text-[19px] font-bold text-ink-strong tracking-tight mb-5 max-lg:mb-3">{title}</h1>
        <div className="flex gap-8 max-lg:flex-col max-lg:gap-4">
          <nav
            aria-label={`${title} sections`}
            className="w-44 shrink-0 flex flex-col gap-0.5 sticky top-0 self-start max-lg:w-auto max-lg:static max-lg:flex-row max-lg:gap-1 max-lg:overflow-x-auto max-lg:overflow-y-hidden max-lg:border-b max-lg:border-bord max-lg:pb-2 max-lg:-mx-4 max-lg:px-4"
          >
            {tabs.map(t => (
              <NavLink key={t.id} to={`${basePath}/${t.id}`} className={tabCls} onClick={guard} end>
                {t.icon} {t.label}
              </NavLink>
            ))}
          </nav>
          <div className="flex-1 min-w-0 max-w-[760px] relative">{children}</div>
        </div>
      </div>
    </div>
  );
}

// One card on a settings tab. `actions` sits on the title row, for a Re-check
// or Refresh that belongs to the whole card rather than to one field.
export function Section({
  id,
  icon,
  title,
  sub,
  actions,
  children,
}: {
  id?: string;
  icon: ReactNode;
  title: string;
  sub?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} className="bg-panel border border-bord rounded-xl p-5 mb-4 scroll-mt-4">
      <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0">
          <h3 className="text-[14px] font-semibold text-ink-strong flex items-center gap-2">
            {icon} {title}
          </h3>
          {sub && <p className="text-[12.5px] text-muted mt-0.5">{sub}</p>}
        </div>
        {actions && <div className="shrink-0 flex items-center gap-2">{actions}</div>}
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}

// Shown at the bottom of a tab while it differs from what the server holds.
// Sticky, so the person never scrolls to find Save, and absent otherwise, so a
// tab with nothing to save has no button to wonder about.
export function UnsavedBar({
  dirty,
  saving = false,
  note,
  onSave,
  onDiscard,
}: {
  dirty: boolean;
  saving?: boolean;
  // A short reminder next to the buttons, e.g. "LAN changes apply after restart".
  note?: string;
  onSave: () => void;
  onDiscard: () => void;
}) {
  if (!dirty) return null;
  return (
    <div
      role="status"
      className="sticky bottom-0 z-10 -mx-1 px-1 pb-1 pt-3 bg-gradient-to-t from-bg via-bg/95 to-transparent"
    >
      <div className="flex items-center gap-3 bg-panel border border-accent/50 rounded-xl px-4 h-12 shadow-[var(--shadow-sm)]">
        <span className="w-2 h-2 rounded-full bg-accent shrink-0" />
        <span className="text-[13px] font-medium text-ink flex-1 truncate">
          Unsaved changes{note ? <span className="text-muted font-normal"> · {note}</span> : null}
        </span>
        <Button size="sm" onClick={onDiscard} disabled={saving}>
          Discard
        </Button>
        <Button size="sm" variant="primary" onClick={onSave} disabled={saving}>
          {saving ? 'Saving...' : 'Save'}
        </Button>
      </div>
    </div>
  );
}

// The browser's own "leave this page?" prompt while there is something to lose.
function useLeaveWarning(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
}
