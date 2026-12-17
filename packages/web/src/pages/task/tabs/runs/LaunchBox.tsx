import { GitBranch, Play } from 'lucide-react';
import type { ProjectDetail, TaskDetail } from '../../../../api';
import { Badge, Button } from '../../../../ui';

// Starting the work from the record: Launch for a task that has never run, Run
// again once the last run has finished. Both call the shell's own start, which
// is the same one the header's primary action calls, confirms included - the
// tab never talks to the runner itself.

export function LaunchBox({
  data,
  project,
  start,
  starting,
}: {
  data: TaskDetail;
  project: ProjectDetail;
  start: () => Promise<void>;
  starting: boolean;
}) {
  const { task } = data;
  const again = data.runs.length > 0;
  // No fallback to the project's default or to any other workflow: a null
  // workflow_id means Dynamic (services/dynamicWorkflow.ts on the server) and
  // always starts, exactly like a task with a real workflow chosen.
  const workflow = project.workflows.find(w => w.id === task.workflow_id);
  const workflowLabel = task.workflow_id == null ? 'Dynamic (no workflow)' : (workflow?.name ?? 'Removed workflow');
  const taskRepos = project.repos.filter(r => task.repo_ids.includes(r.id));
  const repoLabel =
    taskRepos.length === 0
      ? (project.repos[0]?.name ?? 'no repo')
      : taskRepos.length === 1
        ? taskRepos[0].name
        : `${taskRepos.length} repos`;

  return (
    <section className="bg-panel2 border border-bord rounded-xl p-4" aria-label={again ? 'Run again' : 'Launch'}>
      {project.repos.length === 0 ? (
        <div className="text-[13px] text-muted">This project has no repository yet. Add one in project Settings.</div>
      ) : (
        <div className="flex gap-2.5 items-center flex-wrap">
          <Badge color="var(--accent)">
            <GitBranch size={10} /> {workflowLabel}
          </Badge>
          <span className="text-[12.5px] text-muted">
            on <b className="text-ink font-medium">{repoLabel}</b>
          </span>
          <span className="flex-1" />
          <Button variant="primary" onClick={() => void start()} disabled={starting}>
            <Play size={13} /> {again ? 'Run again' : 'Start run'}
          </Button>
        </div>
      )}
    </section>
  );
}
