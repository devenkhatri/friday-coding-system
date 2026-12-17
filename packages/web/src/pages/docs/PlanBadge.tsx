import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { CheckCircle2, ListChecks, RefreshCw } from 'lucide-react';
import { type Doc, type DocBreakdownResult } from '../../api';
import { Button, Spinner, formatTaskId, toastError } from '../../ui';
import { breakdownDoc } from './helpers';

// The derived state a plan row shows, never stored as a flag so it cannot go
// stale (docs/workflow-simplification-plan.md, Phase 4, "The state a plan row
// shows"). Used both in the list (a compact row) and in the open pane (the
// full width). `busy` - this component's own request in flight - takes
// priority over the document's own `plan_state` so the person sees their click
// respond immediately; once it settles, a docs refetch (already wired through
// every project-scoped `state` event, see live.ts) keeps the badge honest for
// every other viewer and across a reload.
export function PlanBadge({
  doc,
  projectId,
  prefix,
  onBrokenDown,
}: {
  doc: Doc;
  projectId: string;
  prefix: string | null;
  onBrokenDown: (doc: Doc, result: DocBreakdownResult) => void;
}) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const state = busy ? 'breaking_down' : doc.plan_state;

  const run = async () => {
    setBusy(true);
    try {
      const result = await breakdownDoc(projectId, doc.id);
      onBrokenDown(doc, result);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  if (state === 'breaking_down') {
    return (
      <span className="inline-flex items-center gap-1.5 text-[11.5px] text-muted">
        <Spinner className="w-3! h-3!" /> Breaking down
      </span>
    );
  }

  if (state === 'converted' || state === 'done') {
    const umbrella = doc.umbrella;
    return (
      <span className="inline-flex items-center gap-1.5 flex-wrap text-[11.5px]">
        <span className="inline-flex items-center gap-1 text-ok">
          <CheckCircle2 size={12} /> {state === 'done' ? 'Done' : 'Converted to tasks'}
        </span>
        {umbrella && (
          <>
            <button
              onClick={() => navigate(`/projects/${projectId}/board?task=${umbrella.id}`)}
              className="text-accent hover:underline"
            >
              {formatTaskId(prefix, umbrella.task_number, umbrella.id)} {umbrella.title}
            </button>
            <span className="text-faint">
              {umbrella.children_total} task{umbrella.children_total === 1 ? '' : 's'}, {umbrella.children_done} done
            </span>
          </>
        )}
      </span>
    );
  }

  const changed = state === 'changed';
  return (
    <span className="inline-flex items-center gap-2 flex-wrap">
      <span className={`text-[11.5px] ${changed ? 'text-warn' : 'text-faint'}`}>
        {changed ? 'Changed since breakdown' : 'Not broken down'}
      </span>
      <Button size="sm" variant={changed ? 'default' : 'primary'} onClick={() => void run()} disabled={busy}>
        {changed ? <RefreshCw size={12} /> : <ListChecks size={12} />}
        {changed ? 'Break down the changes' : 'Break down into tasks'}
      </Button>
    </span>
  );
}
