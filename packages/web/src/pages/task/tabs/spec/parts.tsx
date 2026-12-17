// The section heading every block on this tab uses to introduce itself. Ported
// from the pre-tabs shared.tsx (git show 198f8f0^:packages/web/src/pages/task/shared.tsx),
// which the shell no longer carries now that the tabs each own their own body.

export function SectionTitle({
  icon,
  children,
  right,
}: {
  icon?: React.ReactNode;
  children: React.ReactNode;
  right?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between mb-2">
      <h3 className="text-[12px] font-semibold text-muted uppercase tracking-wider inline-flex items-center gap-1.5">
        {icon}
        {children}
      </h3>
      {right}
    </div>
  );
}
