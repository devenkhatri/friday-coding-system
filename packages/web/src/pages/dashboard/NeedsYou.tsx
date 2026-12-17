import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertOctagon,
  AlertTriangle,
  ArrowRight,
  ExternalLink,
  GitPullRequest,
  Inbox,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import {
  api,
  type DashboardDraft,
  type DashboardFailure,
  type DashboardPayload,
  type DashboardReviewItem,
  type WaitingQuestion,
} from '../../api';
import { Badge, Button, formatTaskId, timeAgo, toastError, useToast } from '../../ui';
import { SectionLabel } from './SectionLabel';
import { shortSince, taskPath } from './helpers';
import { gateNoun } from '../task/header/state';

// The one part of the dashboard that is a to-do list rather than a report: the three
// kinds of thing that stop until a person acts. A question with no answer, a task
// sitting in review with a pull request open, and a run that failed. Each group
// disappears when it is empty, and so does the whole section - the header sentence
// has already said "nothing is waiting on you" by then.

export function NeedsYou({ data }: { data: DashboardPayload }) {
  const { waiting, review, failed } = data;
  // Older payloads (fixtures written before drafts and stopped stages joined
  // the list) carry neither.
  const drafts = data.drafts ?? [];
  const stopped = data.stopped_stages ?? [];
  if (!waiting.length && !stopped.length && !drafts.length && !review.length && !failed.length) return null;
  return (
    <section className="mb-8">
      <SectionLabel icon={<Inbox size={13} />}>Needs you</SectionLabel>
      <div className="space-y-2">
        {/* A stage a person stopped by hand waits on them exactly as a question
            does (docs/task-chat-plan.md, decision 12): nothing runs until they
            resume, revise or skip it from the task's Chat tab. */}
        {stopped.map(s => (
          <Link
            // Keyed by the run, not the task: stoppedStages() returns one row
            // per run, and a task running across two repositories can stop on
            // a stage of each.
            key={`s${s.run_id}`}
            to={taskPath(s.project_id, s.task_id)}
            className="flex items-center gap-3.5 bg-panel border border-warn/35 rounded-xl px-4 py-3 hover:border-warn transition-colors group"
          >
            <span className="w-2 h-2 rounded-full bg-warn shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-[13.5px] font-medium text-ink sm:truncate max-sm:line-clamp-2">
                {s.stage_title} stopped on {formatTaskId(s.project_prefix, s.task_number, s.task_id)}
              </div>
              <div className="text-[12px] text-muted mt-0.5">
                {s.project_name} · {s.task_title}
              </div>
            </div>
            <ArrowRight size={15} className="text-faint group-hover:text-warn transition-colors shrink-0" />
          </Link>
        ))}
        {waiting.map(q => (
          <Link
            key={`q${q.id}`}
            to={taskPath(q.project_id, q.task_id)}
            className="flex items-center gap-3.5 bg-panel border border-warn/35 rounded-xl px-4 py-3 hover:border-warn transition-colors group"
          >
            <span className="w-2 h-2 rounded-full bg-warn pulse-dot shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-[13.5px] font-medium text-ink sm:truncate max-sm:line-clamp-2">{waitingText(q)}</div>
              <div className="text-[12px] text-muted mt-0.5">
                {q.project_name} · {formatTaskId(q.project_prefix, q.task_number, q.task_id)} {q.task_title} ·{' '}
                {timeAgo(q.created_at)}
              </div>
            </div>
            <ArrowRight size={15} className="text-faint group-hover:text-warn transition-colors shrink-0" />
          </Link>
        ))}
        {/* A draft Friday finished, or could not finish, is a decision too - it just
            has no question to show, only a ticket to open on the board. */}
        {drafts.map(d => (
          <DraftRow key={`d${d.id}`} item={d} />
        ))}
        {review.map(t => (
          <ReviewRow key={`r${t.task_id}`} item={t} />
        ))}
        {failed.map(f => (
          <FailedRow key={`f${f.run_id}`} item={f} />
        ))}
      </div>
    </section>
  );
}

// A gate row says what the person has to do in the task header's words, since the
// question's own text is the runner writing to itself ("Review the \"Produce\" stage output...").
function waitingText(q: WaitingQuestion): string {
  if (q.kind !== 'gate') return q.question;
  return `Review the ${gateNoun(q.target, q.stage_id, q.stage_title)}`;
}

// A row that carries a second control - a PR link, a Retry button - cannot itself be
// an anchor: an <a> or a <button> nested inside an <a> is invalid HTML, and browsers
// do genuinely mishandle it. Instead the title's link stretches over the row with a
// full-bleed pseudo-element, and the control sits above it on its own stacking layer.
const ROW_LINK = 'after:absolute after:inset-0 after:rounded-xl';

// The link opens the board with the draft's dialog already up (?draft=), the same
// way the assistant's open_draft does, so the review is one click from here.
function DraftRow({ item }: { item: DashboardDraft }) {
  const failed = item.status === 'error';
  return (
    <Link
      to={`/projects/${item.project_id}/board?draft=${item.id}`}
      className={`flex items-center gap-3.5 bg-panel border rounded-xl px-4 py-3 transition-colors group ${
        failed ? 'border-danger/35 hover:border-danger' : 'border-accent/35 hover:border-accent'
      }`}
    >
      {failed ? (
        <AlertTriangle size={15} className="text-danger shrink-0" />
      ) : (
        <Sparkles size={15} className="text-accent shrink-0" />
      )}
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-medium text-ink sm:truncate max-sm:line-clamp-2">{item.title}</div>
        <div className="text-[12px] text-muted mt-0.5">
          {item.project_name} · {failed ? 'Could not be written. Open it to try again.' : 'Ready to review'}
        </div>
      </div>
      <ArrowRight
        size={15}
        className={`shrink-0 transition-colors ${failed ? 'text-faint group-hover:text-danger' : 'text-faint group-hover:text-accent'}`}
      />
    </Link>
  );
}

function ReviewRow({ item }: { item: DashboardReviewItem }) {
  return (
    <div className="relative flex items-center gap-3.5 bg-panel border border-ok/30 rounded-xl px-4 py-3 hover:border-ok transition-colors group">
      <GitPullRequest size={15} className="text-ok shrink-0" />
      <div className="min-w-0 flex-1">
        <Link
          to={taskPath(item.project_id, item.task_id)}
          className={`block text-[13.5px] font-medium text-ink sm:truncate max-sm:line-clamp-2 ${ROW_LINK}`}
        >
          <span className="text-muted font-mono text-[12.5px] mr-1.5">
            {formatTaskId(item.project_prefix, item.task_number, item.task_id)}
          </span>
          {item.task_title}
        </Link>
        <div className="text-[12px] text-muted mt-0.5">
          {item.project_name} · Ready to merge · waited {shortSince(item.since)}
        </div>
      </div>
      {item.pr_url && (
        // The pull request lives on GitHub, so it opens away from Friday.
        <a
          href={item.pr_url}
          target="_blank"
          rel="noreferrer"
          className="relative inline-flex items-center gap-1 text-[12.5px] font-medium text-ok hover:underline shrink-0"
        >
          View PR <ExternalLink size={12} />
        </a>
      )}
      <ArrowRight size={15} className="text-faint group-hover:text-ok transition-colors shrink-0" />
    </div>
  );
}

function FailedRow({ item }: { item: DashboardFailure }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  // The same action the board's Rerun uses: POST /api/tasks/:id/start with an empty
  // body, which re-resolves the workflow and repos from the task itself. Nothing the
  // dashboard would have to ask for.
  const retry = async () => {
    setBusy(true);
    try {
      await api.post(`/api/tasks/${item.task_id}/start`, {});
      toast('Run started');
      await qc.invalidateQueries({ queryKey: ['dashboard'] });
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative flex items-start gap-3.5 bg-panel border border-danger/30 rounded-xl px-4 py-3 hover:border-danger transition-colors">
      <AlertOctagon size={15} className="text-danger shrink-0 mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 min-w-0">
          <Link
            to={taskPath(item.project_id, item.task_id)}
            className={`text-[13.5px] font-medium text-ink sm:truncate max-sm:line-clamp-2 ${ROW_LINK}`}
          >
            <span className="text-muted font-mono text-[12.5px] mr-1.5">
              {formatTaskId(item.project_prefix, item.task_number, item.task_id)}
            </span>
            {item.task_title}
          </Link>
          {item.incident_open && (
            <Badge color="var(--red)" soft className="shrink-0">
              incident open
            </Badge>
          )}
        </div>
        <div className="text-[12px] text-muted mt-0.5">
          {item.project_name} · {item.workflow_name} · failed {timeAgo(item.finished_at)}
        </div>
        {item.error && (
          <div className="text-[11.5px] font-mono text-danger/90 mt-1.5 bg-danger-soft rounded px-2 py-1 truncate">
            {item.error}
          </div>
        )}
      </div>
      <Button size="sm" onClick={() => void retry()} disabled={busy} className="relative shrink-0">
        <RotateCcw size={12.5} /> {busy ? 'Starting...' : 'Retry'}
      </Button>
    </div>
  );
}
