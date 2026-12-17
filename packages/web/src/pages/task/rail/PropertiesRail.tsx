import { useState } from 'react';
import { Check, ChevronDown, ExternalLink, GitBranch, Play, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { PRIORITIES, type ProjectDetail, type TaskDetail } from '../../../api';
import { Badge, Button, Input, Select } from '../../../ui';
import { STATUS_COLOR, STATUS_LABELS } from '../status';
import { EffortChips } from '../../../components/EffortChips';
import { AutopilotBadge } from '../../../components/AutopilotBadge';
import { AutopilotSwitch } from '../../../components/AutopilotSwitch';
import { DeleteTask, LabelsField, Prop, ReposField } from './fields';
import { deleteBlockedReason } from '../header/state';

// The record of what this ticket *is*, beside whichever tab is open
// (docs/task-tabs-plan.md, "Rail"). It came back from before PR #138 and was
// trimmed on the way: the branch, the cost and the context size belong to a run
// and live on the Runs tab now, and the subtasks and the ticket order describe
// the ask, so they live on the Spec tab. What is left is what a person edits
// about the ticket itself, plus the two decisions the rail is the calmest place
// to make - approve it, or send it back.
//
// Under lg there is no room for a column, so the same fields collapse to a
// disclosure that sits under the tab bar, shut until asked for.

export function PropertiesRail({
  data,
  project,
  patch,
  start,
  starting,
  finish,
  onDelete,
}: {
  data: TaskDetail;
  project: ProjectDetail;
  patch: (b: Record<string, unknown>) => Promise<void>;
  start: () => Promise<void>;
  starting: boolean;
  finish: (action: 'approve' | 'reopen') => Promise<void>;
  onDelete?: () => Promise<void>;
}) {
  const { task } = data;
  const [open, setOpen] = useState(false);

  // A follow-up's re-verify runs detached, with no run of its own (services/
  // reverify.ts), so the task can still say 'review' or 'done' in the database
  // while it is recording - reads as 'Running', with neither action offered,
  // until that recording finishes.
  const reverifying = !!data.reverify?.running;
  const status = reverifying && (task.status === 'review' || task.status === 'done') ? 'running' : task.status;
  const overdue = task.due_date && status !== 'done' && new Date(task.due_date + 'T23:59:59') < new Date();
  const video = data.target === 'video';
  const prUrl = [...data.runs].reverse().find(r => r.pr_url)?.pr_url ?? null;

  return (
    <aside
      aria-label="Task properties"
      // lg:order-2 rather than DOM order: under lg the disclosure has to come
      // first, right under the tab bar, and on lg the same element is the column
      // on the right of the open tab.
      className="shrink-0 w-[252px] border-l border-bord flex flex-col min-h-0 lg:order-2 max-lg:w-full max-lg:border-l-0 max-lg:border-b"
    >
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        aria-controls="task-rail-fields"
        className="lg:hidden shrink-0 flex items-center gap-2 px-6 h-9 text-[12.5px] font-medium text-muted hover:text-ink transition-colors"
      >
        <SlidersHorizontal size={13} /> Properties
        <ChevronDown size={13} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <div
        id="task-rail-fields"
        data-assistant-scroll="Task properties"
        className={`flex-1 min-h-0 overflow-y-auto px-4 py-4 space-y-4.5 max-lg:px-6 max-lg:pt-0 ${
          open ? '' : 'max-lg:hidden'
        }`}
      >
        <Prop label="Status">
          <Badge color={STATUS_COLOR[status]} soft={!!STATUS_COLOR[status]}>
            {STATUS_LABELS[status] ?? status}
          </Badge>
          {status === 'review' && (
            <div className="flex flex-col gap-1.5 mt-2.5">
              <Button size="sm" variant="primary" onClick={() => void finish('approve')}>
                <Check size={13} /> Approve, mark done
              </Button>
              <Button size="sm" onClick={() => void finish('reopen')}>
                <RotateCcw size={13} /> Send back to Ready
              </Button>
            </div>
          )}
          {/* Done is not frozen: approval removes the worktree but keeps the
              branch, so the workflow can simply run again on it. */}
          {status === 'done' && (
            <div className="flex flex-col gap-1.5 mt-2.5">
              <Button size="sm" onClick={() => void start()} disabled={starting}>
                <Play size={13} /> Rerun this task
              </Button>
              <div className="text-[10.5px] text-faint">
                {video
                  ? 'Runs the workflow again to make a new cut. The earlier runs and cuts stay on record.'
                  : 'Reruns the workflow on the same branch. A finished task takes no messages, so this is the way to keep working on it.'}
              </div>
            </div>
          )}
        </Prop>

        {prUrl && !video && (
          <Prop label="Pull request">
            <a
              href={prUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 text-[13px] text-accent hover:underline break-all"
            >
              <GitBranch size={12} className="shrink-0" /> {prUrl.replace(/^https:\/\/github\.com\//, '')}{' '}
              <ExternalLink size={11} className="shrink-0" />
            </a>
          </Prop>
        )}

        <Prop label="Priority">
          <Select className="w-full" value={task.priority} onChange={e => void patch({ priority: e.target.value })}>
            {PRIORITIES.map(p => (
              <option key={p}>{p}</option>
            ))}
          </Select>
        </Prop>

        <Prop label="Assignee">
          <Select
            className="w-full"
            value={String(task.assignee_id ?? '')}
            onChange={e => void patch({ assignee_id: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">Unassigned</option>
            {project.members.map(m => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </Select>
        </Prop>

        <Prop label="Due date">
          <Input
            type="date"
            value={task.due_date ?? ''}
            onChange={e => void patch({ due_date: e.target.value || null })}
            className={overdue ? 'border-danger! text-danger' : ''}
          />
          {overdue && <div className="text-[11px] text-danger mt-1">overdue</div>}
        </Prop>

        {/* A change here reaches the next stage to start, never the one already
            running, which is what makes it safe to offer mid-run. */}
        <Prop label="Effort">
          <EffortChips
            target={data.target}
            value={task.effort_level}
            onChange={level => void patch({ effort_level: level })}
          />
        </Prop>

        {/* Task #122: safe to flip mid-run. On hands the next checkpoint (and
            any question already open) to the counter agent; off gives the
            next one back to a person, and lets a decision already being made
            fall to them too. */}
        {!video && (
          <Prop label="Autopilot">
            <AutopilotBadge driving={task.driving} by={task.driving_by} className="mb-1.5" />
            <AutopilotSwitch
              value={task.autopilot}
              onChange={choice => void patch({ autopilot: choice })}
              labelled
              driving={task.driving}
              drivingBy={task.driving_by}
              pausedReason={project.project.autopilot_paused_reason}
              feature={data.subtasks.length > 0}
            />
          </Prop>
        )}

        <LabelsField task={task} project={project} patch={patch} />

        <div className="border-t border-bord pt-4 space-y-4.5">
          <Prop label="Workflow">
            <Select
              className="w-full"
              aria-label="Workflow"
              value={String(task.workflow_id ?? '')}
              onChange={e => void patch({ workflow_id: e.target.value ? Number(e.target.value) : null })}
            >
              <option value="">Dynamic (no workflow)</option>
              {project.workflows.map(w => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </Select>
          </Prop>
          {!video && (
            <>
              <ReposField task={task} project={project} patch={patch} />
              <div className="text-[11px] text-faint leading-relaxed">
                Starting this task, by hand or by auto-run, uses these.
              </div>
            </>
          )}
        </div>

        {onDelete && (
          <div className="border-t border-bord pt-4">
            <DeleteTask onDelete={onDelete} blocked={deleteBlockedReason(data)} />
          </div>
        )}
      </div>
    </aside>
  );
}
