import { useEffect, useRef, useState } from 'react';
import { Check, GitBranch, Tag, Trash2 } from 'lucide-react';
import { type ProjectDetail, type Task } from '../../../api';
import { Badge, Button } from '../../../ui';

// The rail's field parts, kept apart from PropertiesRail itself so neither file
// grows past the size where it stops being readable. Every one of them edits
// through the same `patch` the rest of the dialog uses; none of them holds
// server state of its own.

export function Prop({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-[10.5px] font-semibold text-faint uppercase tracking-wider mb-1.5">{label}</div>
      {children}
    </div>
  );
}

// Labels are a set, not a value, so they get a popover of toggles rather than a
// select. It closes on an outside press; Escape is left to the dialog, which is
// the layer a person means by it when a popover this small is open.
export function LabelsField({
  task,
  project,
  patch,
}: {
  task: Task;
  project: ProjectDetail;
  patch: (b: Record<string, unknown>) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPress = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPress);
    return () => document.removeEventListener('mousedown', onPress);
  }, []);

  const toggle = (id: number) => {
    const next = task.label_ids.includes(id) ? task.label_ids.filter(x => x !== id) : [...task.label_ids, id];
    void patch({ label_ids: next });
  };

  return (
    <Prop label="Labels">
      <div ref={ref} className="relative">
        <div className="flex flex-wrap gap-1.5 mb-1.5">
          {task.label_ids.length === 0 && <span className="text-[12px] text-faint">None</span>}
          {task.label_ids.map(id => {
            const l = project.labels.find(x => x.id === id);
            return l ? (
              <Badge key={id} color={l.color} soft>
                {l.name}
              </Badge>
            ) : null;
          })}
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setOpen(o => !o)}
          className="h-7! border border-bord w-full justify-start"
        >
          <Tag size={12} /> Edit labels
        </Button>
        {open && (
          <div className="absolute top-9 left-0 z-30 bg-panel border border-bord rounded-xl shadow-[var(--shadow)] p-2 w-52 fade-in">
            {project.labels.length === 0 && (
              <div className="text-[12px] text-faint px-1.5 py-1">
                No labels in this project yet. Create them in Settings.
              </div>
            )}
            {project.labels.map(l => (
              <button
                key={l.id}
                onClick={() => toggle(l.id)}
                className="flex items-center gap-2 w-full px-1.5 h-7.5 rounded-lg hover:bg-panel2 transition-colors"
              >
                <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: l.color }} />
                <span className="text-[12.5px] flex-1 text-left">{l.name}</span>
                {task.label_ids.includes(l.id) && <Check size={13} className="text-accent" />}
              </button>
            ))}
          </div>
        )}
      </div>
    </Prop>
  );
}

// One chip per repository in the project, pressed on or off: a task can run on
// more than one, and the header's Start warns when it would mean two runs.
export function ReposField({
  task,
  project,
  patch,
}: {
  task: Task;
  project: ProjectDetail;
  patch: (b: Record<string, unknown>) => Promise<void>;
}) {
  return (
    <Prop label="Repositories">
      <div className="flex flex-wrap gap-1.5 pt-0.5">
        {project.repos.length === 0 && <span className="text-[12px] text-faint">No repos in this project yet.</span>}
        {project.repos.map(r => {
          const active = task.repo_ids.includes(r.id);
          return (
            <button
              key={r.id}
              type="button"
              onClick={() => {
                const next = active ? task.repo_ids.filter(x => x !== r.id) : [...task.repo_ids, r.id];
                void patch({ repo_ids: next });
              }}
              className={`inline-flex items-center gap-1 px-2 h-7 rounded-md text-[12px] font-medium border transition-colors ${
                active ? 'bg-accent text-accent-fg border-accent' : 'bg-panel2 text-muted border-bord hover:text-ink'
              }`}
            >
              <GitBranch size={10} className="shrink-0" />
              {r.name}
            </button>
          );
        })}
      </div>
    </Prop>
  );
}

// The last thing on the rail, and the only destructive one, so it confirms in
// place rather than through a dialog stacked on the dialog.
export function DeleteTask({
  onDelete,
  blocked = null,
}: {
  onDelete: () => Promise<void>;
  // Why deleting is not possible right now; the button is disabled and says so.
  blocked?: string | null;
}) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);

  if (!confirming)
    return (
      <div className="space-y-1">
        <Button
          size="sm"
          variant="ghost"
          disabled={!!blocked}
          onClick={() => setConfirming(true)}
          className="w-full justify-start text-danger hover:text-danger"
        >
          <Trash2 size={12} /> Delete task
        </Button>
        {blocked && <p className="text-[11.5px] leading-snug text-muted">{blocked}</p>}
      </div>
    );

  return (
    <div className="space-y-2">
      <p className="text-[12px] text-ink">Delete this task? This cannot be undone.</p>
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="danger"
          disabled={deleting}
          onClick={() =>
            void (async () => {
              setDeleting(true);
              await onDelete();
              setDeleting(false);
            })()
          }
        >
          {deleting ? 'Deleting...' : 'Confirm delete'}
        </Button>
        <Button size="sm" onClick={() => setConfirming(false)} disabled={deleting}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
