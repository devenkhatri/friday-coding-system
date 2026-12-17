// How the editor shows a workflow's stages: the rail's reorderable List, or the
// Map. A control of its own file rather than more of WorkflowEditor.tsx, which
// is already well past the house file-size guideline.

export type StageView = 'list' | 'map';

const VIEWS: { id: StageView; label: string }[] = [
  { id: 'list', label: 'List' },
  { id: 'map', label: 'Map' },
];

export function StageViewSwitch({ value, onChange }: { value: StageView; onChange: (view: StageView) => void }) {
  return (
    <div className="inline-flex rounded-md border border-bord bg-panel p-0.5" role="group" aria-label="Stage view">
      {VIEWS.map(v => {
        const on = v.id === value;
        return (
          <button
            key={v.id}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(v.id)}
            className={`px-2 h-5 rounded text-[11px] font-medium transition-colors ${
              on ? 'bg-accent-soft text-accent' : 'text-faint hover:text-ink'
            }`}
          >
            {v.label}
          </button>
        );
      })}
    </div>
  );
}
