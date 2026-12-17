import type { ReactNode } from 'react';

// The 12px uppercase heading every dashboard section wears, with its icon. One
// component so the sections cannot drift apart by a pixel; `action` is the slot the
// Projects heading puts its "New project" button in.
export function SectionLabel({
  icon,
  children,
  action,
  className = '',
}: {
  icon: ReactNode;
  children: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={`flex items-center gap-2 mb-2.5 ${className}`}>
      <h2 className="text-[12px] font-semibold text-faint uppercase tracking-wider flex items-center gap-1.5 flex-1">
        {icon} {children}
      </h2>
      {action}
    </div>
  );
}
