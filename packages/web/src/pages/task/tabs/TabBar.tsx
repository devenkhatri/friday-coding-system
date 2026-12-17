import { useRef } from 'react';
import type { TaskDetail } from '../../../api';
import { tabBadge } from './badges';
import { TAB_IDS, tabLabel, type TabId } from './types';

// The seven tabs, with a count or a dot where it helps (docs/task-tabs-plan.md,
// "Tab bar"). Everything the bar says is derived from the task payload, so a
// badge can never disagree with the tab it sits on.
//
// Hand-rolled rather than the shared Tabs primitive because the panel lives
// outside this component: the bar has to point aria-controls at the shell's
// panel, and label each tab with what its badge means, which a generic
// trigger cannot.

export function TabBar({
  data,
  active,
  onSelect,
}: {
  data: TaskDetail;
  active: TabId;
  onSelect: (tab: TabId) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  // Arrow keys move between tabs the way a tablist is expected to, wrapping at
  // both ends; the focus follows the selection, so the panel below always
  // belongs to the tab the reader is on.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const i = TAB_IDS.indexOf(active);
    const last = TAB_IDS.length - 1;
    let next: TabId | null = null;
    if (e.key === 'ArrowRight') next = TAB_IDS[(i + 1) % TAB_IDS.length];
    else if (e.key === 'ArrowLeft') next = TAB_IDS[(i - 1 + TAB_IDS.length) % TAB_IDS.length];
    else if (e.key === 'Home') next = TAB_IDS[0];
    else if (e.key === 'End') next = TAB_IDS[last];
    if (!next) return;
    e.preventDefault();
    onSelect(next);
    ref.current?.querySelector<HTMLButtonElement>(`#task-tab-${next}`)?.focus();
  };

  return (
    <div
      ref={ref}
      role="tablist"
      aria-label="Task"
      onKeyDown={onKeyDown}
      // Under lg the seven do not fit, so the bar scrolls sideways rather than
      // wrapping onto a second line that would eat the thread's height.
      className="shrink-0 flex items-center gap-1 px-6 border-b border-bord overflow-x-auto overflow-y-hidden"
    >
      {TAB_IDS.map(tab => {
        const on = tab === active;
        const badge = tabBadge(data, tab);
        return (
          <button
            key={tab}
            id={`task-tab-${tab}`}
            role="tab"
            type="button"
            aria-selected={on}
            aria-controls="task-tab-panel"
            tabIndex={on ? 0 : -1}
            onClick={() => onSelect(tab)}
            className={`shrink-0 inline-flex items-center gap-1.5 px-3 h-9 text-[13px] font-medium border-b-2 -mb-px transition-colors ${
              on ? 'border-accent text-ink-strong' : 'border-transparent text-muted hover:text-ink'
            }`}
          >
            {tabLabel(tab, data.target)}
            {badge &&
              (badge.count === null ? (
                <span
                  title={badge.title}
                  aria-label={badge.title}
                  className="w-1.5 h-1.5 rounded-full bg-accent shrink-0"
                />
              ) : (
                <span
                  title={badge.title}
                  className="px-1.5 h-4.5 min-w-4.5 rounded-full bg-panel2 border border-bord text-[10.5px] text-muted inline-flex items-center justify-center shrink-0"
                >
                  {badge.count}
                </span>
              ))}
          </button>
        );
      })}
    </div>
  );
}
