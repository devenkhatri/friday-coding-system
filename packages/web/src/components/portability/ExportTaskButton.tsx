import { useState } from 'react';
import { Download } from 'lucide-react';
import { Button, toastError } from '../../ui';
import { download } from './upload';

export function ExportTaskButton({ taskId, title }: { taskId: number; title: string }) {
  const [busy, setBusy] = useState(false);
  const doExport = async () => {
    setBusy(true);
    await download(`/api/tasks/${taskId}/export`, `${title}.friday-task.json`, toastError);
    setBusy(false);
  };
  return (
    <Button
      size="sm"
      disabled={busy}
      title="Save this task as a file another Friday can import"
      onClick={() => void doExport()}
    >
      <Download size={12} /> Export
    </Button>
  );
}
