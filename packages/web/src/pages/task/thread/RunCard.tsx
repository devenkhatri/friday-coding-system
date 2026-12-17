import { GitBranch } from 'lucide-react';
import type { ProjectDetail, Run, TaskDetail } from '../../../api';
import { timeAgo } from '../../../ui';
import { ThreadDetails } from './parts';
import type { RunItem } from './types';

// The divider between one attempt at a task and the next. A task with a single
// run never draws it - there is nothing to tell apart, and "Run 1 of 1" is the
// runner's vocabulary leaking onto the page (docs/task-page-plan.md, "Plain
// words"). ThreadView is what drops it; this only has to read well when it is
// drawn.

// How much static context a run's prompts carried: plain below 1000 characters,
// one decimal in thousands - "640" next to "18.4K", never "18400".
function formatContextChars(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);
}

// Who pressed Start. The run row does not record it, but the activity the
// lifecycle writes alongside does (services/runner/lifecycle.ts: run_started,
// carrying every run id it began), so the name is read back from there.
function starterName(detail: TaskDetail, run: Run): string | null {
  for (const a of detail.activity) {
    if (a.type !== 'run_started') continue;
    const ids: unknown = a.data.run_ids;
    if (Array.isArray(ids) && (ids as unknown[]).includes(run.id)) return a.user_name ?? null;
  }
  return null;
}

// Product tasks plan, Phase 2e: whether this task's own runs (excluding a
// follow-up's, which always stays on the branch it revises) span more than one
// repository or include a whole-project run - the only cases where naming a
// run's scope tells the reader something a single-repository task's runs do
// not already say for themselves.
function spansScopes(detail: TaskDetail): boolean {
  const followupRunIds = new Set(detail.followups.filter(f => f.run_id != null).map(f => f.run_id));
  const runs = detail.runs.filter(r => !followupRunIds.has(r.id));
  const keys = new Set(runs.map(r => (r.scope === 'project' ? 'project' : `repo:${r.repo_id}`)));
  return keys.size > 1;
}

// "Whole project" for the lead run of a product task, or the repository name
// for a run scoped to one - null when the task's runs never need telling apart.
function scopeLabel(detail: TaskDetail, run: Run, project: ProjectDetail): string | null {
  if (!spansScopes(detail)) return null;
  if (run.scope === 'project') return 'Whole project';
  const repo = project.repos.find(r => r.id === run.repo_id);
  return repo?.name ?? `repo #${run.repo_id}`;
}

export function RunCard({ item, detail, project }: { item: RunItem; detail: TaskDetail; project: ProjectDetail }) {
  const { run } = item;
  const who = starterName(detail, run);
  const scope = scopeLabel(detail, run, project);
  return (
    <div className="pt-1">
      <div className="flex items-center gap-2.5 text-[12px] text-faint">
        <span className="h-px flex-1 bg-bord" />
        <span className="shrink-0">
          Run {item.index} of {item.total} · {run.workflow_name}
          {scope ? ` · ${scope}` : ''}
          {who ? ` · started by ${who}` : ''} · {timeAgo(run.started_at)}
        </span>
        <span className="h-px flex-1 bg-bord" />
      </div>
      <ThreadDetails>
        <div className="flex items-center gap-3 flex-wrap text-[12px] text-faint">
          <span className="inline-flex items-center gap-1">
            <GitBranch size={12} /> {run.branch}
          </span>
          <span>${(run.cost_usd ?? 0).toFixed(3)}</span>
          {run.context_chars > 0 && <span>{formatContextChars(run.context_chars)} chars of context</span>}
        </div>
      </ThreadDetails>
    </div>
  );
}
