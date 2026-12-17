import * as React from 'react';
import * as TabsPrimitive from '@radix-ui/react-tabs';

export function Tabs({
  tabs,
  active,
  onChange,
}: {
  tabs: { id: string; label: React.ReactNode }[];
  active: string;
  onChange: (id: string) => void;
}) {
  return (
    <TabsPrimitive.Root value={active} onValueChange={onChange}>
      <TabsPrimitive.List className="flex items-center gap-1 border-b border-bord overflow-x-auto overflow-y-hidden">
        {tabs.map(t => (
          <TabsPrimitive.Trigger
            key={t.id}
            value={t.id}
            className={`px-3 h-8.5 text-[13px] font-medium border-b-2 -mb-px transition-colors shrink-0 ${
              active === t.id ? 'border-accent text-ink-strong' : 'border-transparent text-muted hover:text-ink'
            }`}
          >
            {t.label}
          </TabsPrimitive.Trigger>
        ))}
      </TabsPrimitive.List>
    </TabsPrimitive.Root>
  );
}
