import { useState } from 'react';
import { Download } from 'lucide-react';
import { Button, Select, toastError } from '../../ui';
import { download } from './upload';

const TASK_FILTERS = [
  { value: 'all', label: 'All tasks' },
  { value: 'open', label: 'Open tasks only' },
  { value: 'done', label: 'Done tasks only' },
  { value: 'none', label: 'No tasks' },
] as const;

export function ExportProjectButton({ projectId, name }: { projectId: number; name: string }) {
  const [busy, setBusy] = useState(false);
  const [tasks, setTasks] = useState<(typeof TASK_FILTERS)[number]['value']>('all');
  const doExport = async () => {
    setBusy(true);
    await download(`/api/projects/${projectId}/export?tasks=${tasks}`, `${name}.friday-project.json`, toastError);
    setBusy(false);
  };
  return (
    <div className="flex items-center gap-2.5 flex-wrap">
      <Button disabled={busy} onClick={() => void doExport()}>
        <Download size={13} /> {busy ? 'Exporting...' : 'Export project'}
      </Button>
      <span className="inline-flex items-center gap-1.5 text-[12.5px] text-muted">
        Tasks
        <Select
          aria-label="Tasks"
          value={tasks}
          onChange={e => setTasks(e.target.value as (typeof TASK_FILTERS)[number]['value'])}
          className="text-[12.5px]"
        >
          {TASK_FILTERS.map(f => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </Select>
      </span>
      <span className="text-[12px] text-faint">Repos travel as references, never as copies of your checkouts.</span>
    </div>
  );
}
