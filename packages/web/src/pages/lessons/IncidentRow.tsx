import { useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Badge, formatTaskId, timeAgo } from '../../ui';
import type { Incident } from '../../api';

const KIND_LABEL: Record<string, string> = {
  stage_failed: 'stage failed',
  run_failed: 'run failed',
  aborted: 'aborted',
  budget_stop: 'budget stop',
  changes_requested: 'changes requested',
  reopened: 'reopened',
  plan_edited: 'plan edited',
  followup_failed: 'follow-up failed',
};

export function IncidentRow({ i, projectId, prefix }: { i: Incident; projectId: string; prefix: string | null }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-b border-bord last:border-b-0">
      <button onClick={() => setOpen(v => !v)} className="w-full text-left px-3 py-2 hover:bg-panel2 transition-colors">
        <div className="flex items-center gap-2 text-[12.5px]">
          <span
            className={`inline-block w-2 h-2 rounded-full shrink-0 ${i.resolution ? 'bg-ok' : 'bg-danger'}`}
            title={i.resolution ? 'resolved' : 'unresolved'}
          />
          <Badge color={i.kind === 'reopened' || i.kind === 'changes_requested' ? 'var(--yellow)' : 'var(--red)'} soft>
            {KIND_LABEL[i.kind] ?? i.kind}
          </Badge>
          {i.stage_id && <span className="text-muted font-mono text-[11.5px]">{i.stage_id}</span>}
          <span className="text-ink truncate flex-1">{i.symptom.replace(/\s+/g, ' ')}</span>
          <span className="text-faint shrink-0">{timeAgo(i.created_at)}</span>
        </div>
      </button>
      {open && (
        <div className="px-3 pb-3 text-[12.5px] flex flex-col gap-1.5">
          <div className="text-muted">
            Task{' '}
            <Link to={`/projects/${projectId}/board?task=${i.task_id}`} className="text-accent hover:underline">
              {formatTaskId(prefix, i.task_number, i.task_id)} {i.task_title}
            </Link>{' '}
            · run {i.run_id}
            {i.attempt ? ` · attempt ${i.attempt}` : ''}
            {i.workflow_name ? ` · ${i.workflow_name}` : ''}
          </div>
          <pre className="whitespace-pre-wrap break-words font-mono text-[11.5px] text-ink bg-panel2 rounded-lg p-2">
            {i.symptom}
          </pre>
          {i.resolution ? (
            <div>
              <span className="text-ok">Fixed by:</span> <span className="text-ink">{i.resolution}</span>
            </div>
          ) : (
            <div className="text-faint">Not resolved yet.</div>
          )}
          <div className="flex items-center gap-3 text-faint">
            {i.lesson_id ? (
              <span>lesson #{i.lesson_id}</span>
            ) : i.reflected ? (
              <span>post-mortem found nothing durable</span>
            ) : (
              <span>post-mortem pending</span>
            )}
            {i.escalated_task_id && (
              <Link
                to={`/projects/${projectId}/board?task=${i.escalated_task_id}`}
                className="text-accent hover:underline inline-flex items-center gap-1"
              >
                escalated to {formatTaskId(prefix, i.escalated_task_number, i.escalated_task_id)}{' '}
                <ArrowUpRight size={11} />
              </Link>
            )}
            <span className="font-mono">{i.fingerprint}</span>
          </div>
        </div>
      )}
    </div>
  );
}
