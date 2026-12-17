import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Lightbulb } from 'lucide-react';
import { api, type AcceptProposalBody, type TaskProposal, type TaskProposals } from '../../../../api';
import { Badge, Button, formatTaskId, Input, Textarea, toastError } from '../../../../ui';
import { SectionTitle } from './parts';

// docs/autopilot-plan.md, Chunk E2: the tasks a stage drafted instead of doing,
// waiting for a person on the feature's page. Accept makes the task (the same
// createTask every other path uses), Edit changes its words first, Reject
// closes it with an optional reason. Under Autopilot the counter agent decides
// these itself, so a panel that has nothing pending renders nothing at all.

function ProposalRow({
  taskId,
  prefix,
  p,
  atCeiling,
}: {
  taskId: number;
  prefix: string | null;
  p: TaskProposal;
  atCeiling: boolean;
}) {
  const qc = useQueryClient();
  const [mode, setMode] = useState<'view' | 'edit' | 'reject'>('view');
  const [title, setTitle] = useState(p.title);
  const [description, setDescription] = useState(p.description);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const base = `/api/tasks/${taskId}/proposals/${p.id}`;

  const send = async (path: 'accept' | 'reject', body: AcceptProposalBody | { reason: string }) => {
    setBusy(true);
    try {
      await api.post(`${base}/${path}`, body);
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  const waitsOn = p.depends_on.filter((d): d is number => typeof d === 'number');
  return (
    <div className="px-3.5 py-2.5 rounded-lg border border-bord bg-panel2">
      {mode === 'edit' ? (
        <div className="space-y-2">
          <Input aria-label="Title" value={title} onChange={e => setTitle(e.target.value)} />
          <Textarea
            aria-label="Description"
            rows={4}
            value={description}
            onChange={e => setDescription(e.target.value)}
          />
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={() => setMode('view')} disabled={busy}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !title.trim() || atCeiling}
              onClick={() => void send('accept', { title, description })}
            >
              Accept with these edits
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className="text-[13.5px] text-ink font-medium leading-snug">{p.title}</div>
              {p.description && (
                <div className="text-[12.5px] text-muted mt-0.5 leading-relaxed line-clamp-3 whitespace-pre-line">
                  {p.description}
                </div>
              )}
              <div className="text-[11.5px] text-faint mt-1.5 flex items-center gap-1.5 flex-wrap">
                <span>
                  from {formatTaskId(prefix, undefined, p.source_task_id)} · {p.source_stage_id}
                </span>
                {waitsOn.map(d => (
                  <span
                    key={d}
                    className="px-1.5 h-4.5 rounded-full bg-panel border border-bord text-[10px] font-medium inline-flex items-center gap-1"
                  >
                    <Ban size={9} /> waits for {formatTaskId(prefix, undefined, d)}
                  </span>
                ))}
                {p.blocks_me && (
                  <Badge color="var(--yellow)" soft>
                    blocks {formatTaskId(prefix, undefined, p.source_task_id)}
                  </Badge>
                )}
              </div>
            </div>
          </div>
          {mode === 'reject' ? (
            <div className="flex items-center gap-2 mt-2">
              <Input
                aria-label="Reason"
                placeholder="Reason (optional)"
                value={reason}
                onChange={e => setReason(e.target.value)}
              />
              <Button size="sm" onClick={() => setMode('view')} disabled={busy}>
                Cancel
              </Button>
              <Button size="sm" variant="danger" disabled={busy} onClick={() => void send('reject', { reason })}>
                Reject
              </Button>
            </div>
          ) : (
            <div className="flex justify-end gap-2 mt-2">
              <Button size="sm" variant="ghost" onClick={() => setMode('reject')} disabled={busy}>
                Reject
              </Button>
              <Button size="sm" onClick={() => setMode('edit')} disabled={busy}>
                Edit
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={busy || atCeiling}
                title={atCeiling ? 'This feature already holds the most tasks it may' : undefined}
                onClick={() => void send('accept', {})}
              >
                Accept
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function ProposedTasks({ taskId, prefix }: { taskId: number; prefix: string | null }) {
  const { data } = useQuery<TaskProposals>({
    queryKey: ['proposals', taskId],
    queryFn: () => api.get<TaskProposals>(`/api/tasks/${taskId}/proposals`),
  });
  const pending = (data?.proposals ?? []).filter(p => p.status === 'pending');
  if (!data || pending.length === 0) return null;
  const atCeiling = data.children >= data.ceiling;
  return (
    <section className="mb-6">
      <SectionTitle icon={<Lightbulb size={12} />}>
        Proposed tasks
        <span className="text-faint normal-case tracking-normal font-medium"> · {pending.length} waiting for you</span>
      </SectionTitle>
      {atCeiling && (
        <div className="text-[12px] text-faint mb-2">
          This feature already holds {data.ceiling} tasks, the most it may. Reject a proposal or finish some work first.
        </div>
      )}
      <div className="space-y-1.5">
        {pending.map(p => (
          <ProposalRow key={p.id} taskId={taskId} prefix={prefix} p={p} atCeiling={atCeiling} />
        ))}
      </div>
    </section>
  );
}
