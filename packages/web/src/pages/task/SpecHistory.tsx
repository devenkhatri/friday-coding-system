import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RotateCcw } from 'lucide-react';
import { api, type SpecVersion } from '../../api';
import { Badge, Button, Modal, Spinner, timeAgo, toastError, useToast } from '../../ui';

// ---------- spec history ----------

const SPEC_SOURCE_LABELS: Record<string, string> = {
  create: 'Created',
  edit: 'Edited',
  improve: 'AI draft accepted',
  fold: 'Folded in from a run',
  restore: 'Restored',
  import: 'Imported',
};

// Read-only: every version stays exactly as it was written. Restoring an old one
// writes a fresh version with its content rather than rewinding, so this list only
// ever grows.
export function SpecHistoryModal({ taskId, onClose }: { taskId: number; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [restoring, setRestoring] = useState<number | null>(null);
  const { data: versions, isLoading } = useQuery<SpecVersion[]>({
    queryKey: ['task-spec-versions', taskId],
    queryFn: () => api.get(`/api/tasks/${taskId}/spec-versions`),
  });

  const restore = async (version: number) => {
    setRestoring(version);
    try {
      await api.post(`/api/tasks/${taskId}/spec-versions/${version}/restore`);
      await qc.invalidateQueries();
      toast(`Restored version ${version} as a new version`);
    } catch (err) {
      toastError(err);
    } finally {
      setRestoring(null);
    }
  };

  return (
    <Modal open onClose={onClose} title="Spec history" width={640}>
      {isLoading || !versions ? (
        <div className="py-10 flex justify-center">
          <Spinner />
        </div>
      ) : (
        <div className="space-y-3 max-h-[64vh] overflow-y-auto -mx-1 px-1">
          {versions.map((v, i) => (
            <div key={v.id} className="border border-bord rounded-lg px-3.5 py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12.5px]">
                  <Badge>v{v.version}</Badge>
                  <span className="text-ink font-medium">{SPEC_SOURCE_LABELS[v.source] ?? v.source}</span>
                  {v.created_by_name && <span className="text-faint">by {v.created_by_name}</span>}
                  <span className="text-faint">· {timeAgo(v.created_at)}</span>
                </div>
                {i > 0 && (
                  <Button
                    size="sm"
                    disabled={restoring !== null}
                    onClick={() => void restore(v.version)}
                    className="shrink-0"
                  >
                    <RotateCcw size={12} /> Restore this version
                  </Button>
                )}
              </div>
              {v.reason && <div className="text-[12px] text-muted mt-1.5">{v.reason}</div>}
              {v.title_changed && <div className="text-[12px] text-muted mt-1.5">Title changed to "{v.title}"</div>}
              <SpecDiff diff={v.diff} />
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

// A full-context unified diff (see services/spec.ts): every line, so nothing a
// human never asked to see gets collapsed away.
function SpecDiff({ diff }: { diff: string }) {
  const lines = diff.split('\n');
  return (
    <pre className="mt-2 text-[11.5px] leading-relaxed font-mono bg-panel2 border border-bord rounded-lg px-3 py-2 overflow-x-auto whitespace-pre-wrap">
      {lines.map((line, i) => {
        if (line.startsWith('@@'))
          return (
            <div key={i} className="text-faint">
              {line}
            </div>
          );
        if (line.startsWith('+'))
          return (
            <div key={i} className="text-ok bg-ok-soft">
              {line}
            </div>
          );
        if (line.startsWith('-'))
          return (
            <div key={i} className="text-danger bg-danger-soft">
              {line}
            </div>
          );
        return (
          <div key={i} className="text-ink">
            {line || ' '}
          </div>
        );
      })}
    </pre>
  );
}
