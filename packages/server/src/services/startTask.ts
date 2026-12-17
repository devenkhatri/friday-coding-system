import { many, one, parseJson } from '../db.js';
import { PRODUCT_REPO_WHERE } from './repos.js';
import { HttpError } from '../util.js';
import * as runner from './runner.js';
import { dynamicWorkflow } from './dynamicWorkflow.js';
import { resolveRepoId, resolveWorkflowId, taskRepos } from './tasks.js';
import { ensureVideoRepo, videoRepoFor } from './videoRepo.js';
import { targetOf } from './workflowTarget.js';
import type { ProjectRow, RepoRow, TaskRow, WorkflowRow } from '../db/rows.js';
import type { WorkflowDef } from '../workflow-schema.js';

// The start precedence that used to live inline in POST /tasks/:id/start, pulled
// out so the route, the "start: true" flag on POST /projects/:id/tasks, and the
// assistant's start_task action all start a task the same way. scheduler.ts's
// kick() calls resolveStartRepos too, rather than keeping a second copy of the
// same precedence, so there is exactly one place this rule lives.

export interface StartTaskOptions {
  workflow_id?: number | null;
  repo_ids?: number[] | null;
  repo_id?: number | null;
}

// Which repositories a task run should target, by the one precedence
// docs/product-tasks-plan.md settled on: an explicit request (repo_ids, or the
// legacy single repo_id), then the task's own attached repositories
// (taskRepos), then the project's default repository (a person's explicit
// choice in Settings), and otherwise nothing - never the project's first
// repository, the silent fallback this replaces.
//
// A workflow with a project-scope stage may come back empty: its lead run's
// scope stage decides the task's repositories once it runs (runner/lead.ts),
// so an empty list here is the right answer, not a failure. A
// repository-scope-first workflow has nobody left to decide for it, so
// nothing resolved falls back once more, to whichever single non-reference
// repository the project has - a reference repository never counts as that
// one repository, since it has no worktree of its own to run in - and is
// refused when the project has several, naming the fix.
//
// A workflow that targets video runs in the project's video workspace and
// nowhere else, before any other rule (docs/video-plan.md, Sub-project 2): no
// explicit repository, attached repository or default applies to it. The
// workspace is scaffolded by ensureVideoWorkspace() below, which startTask()
// awaits first; here it has to exist already.
export function resolveStartRepos(
  task: Pick<TaskRow, 'id' | 'project_id'>,
  workflowDef: WorkflowDef | null,
  opts: StartTaskOptions = {},
): number[] {
  if (targetOf(workflowDef) === 'video') {
    const video = videoRepoFor(task.project_id);
    if (!video) throw new HttpError(400, 'this project has no video workspace yet');
    return [video.id];
  }
  let repoIds: number[];
  if (opts.repo_ids?.length) {
    // Explicit override from the request.
    repoIds = opts.repo_ids.filter(rid => resolveRepoId(task.project_id, rid) != null);
  } else if (opts.repo_id) {
    // Legacy single-repo override.
    repoIds = [opts.repo_id];
  } else {
    // The task's own attached repos, else the project's default repo.
    repoIds = taskRepos(task.id);
    if (!repoIds.length) {
      const project = one<Pick<ProjectRow, 'default_repo_id'>>(
        'SELECT default_repo_id FROM projects WHERE id = ?',
        task.project_id,
      );
      const defaultRepo =
        project?.default_repo_id != null
          ? one<Pick<RepoRow, 'id'>>(
              'SELECT id FROM repos WHERE id = ? AND project_id = ?',
              project.default_repo_id,
              task.project_id,
            )
          : null;
      if (defaultRepo) repoIds = [defaultRepo.id];
    }
  }
  if (repoIds.length) return repoIds;

  const candidates = many<Pick<RepoRow, 'id'>>(
    `SELECT id FROM repos WHERE project_id = ? AND ${PRODUCT_REPO_WHERE} ORDER BY id`,
    task.project_id,
  );
  // The scope stage decides once it runs - see runner/lead.ts's startLeadRun.
  // An 'auto' stage resolves to project scope by the same repository-count
  // threshold workflow-schema.ts's resolveWorkflowScopes uses at run start, so
  // this has to agree with it: more than one non-reference repository, or it
  // is repo scope and falls through to the fallback below like any other stage.
  if (workflowDef?.stages.some(s => s.scope === 'project' || (s.scope === 'auto' && candidates.length > 1))) {
    return [];
  }
  if (candidates.length === 1) return [candidates[0].id]; // nothing to decide
  if (candidates.length > 1) {
    throw new HttpError(
      400,
      'this task has no repository to run on: attach one, set a default repository in Settings, or use a workflow that starts with a whole-project stage',
    );
  }
  throw new HttpError(400, 'this project has no repository yet');
}

// Scaffolding the video workspace copies the template, commits it and runs
// npm install, so two video tasks started together must share one attempt
// rather than both copying into the same folder. The only state this module
// keeps, and it lives only while a scaffold is in flight.
const scaffolding = new Map<number, Promise<RepoRow>>();

export function ensureVideoWorkspace(projectId: number): Promise<RepoRow> {
  const existing = videoRepoFor(projectId);
  if (existing) return Promise.resolve(existing);
  let pending = scaffolding.get(projectId);
  if (!pending) {
    pending = ensureVideoRepo(projectId, { deferInstall: true }).finally(() => scaffolding.delete(projectId));
    scaffolding.set(projectId, pending);
  }
  return pending;
}

export async function startTask(
  taskId: number,
  userId: number,
  opts: StartTaskOptions = {},
): Promise<ReturnType<typeof runner.startTaskForRepos>> {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) throw new HttpError(404, 'task not found');
  // docs/product-tasks-plan.md, Phase 5a: a task with children is an umbrella.
  // Its own status is derived from them (db/migrations.ts's 0044 triggers), and
  // it is never itself the thing that runs - starting it would cut a branch and
  // open a PR for a ticket whose actual work already lives on its subtasks.
  if (one('SELECT 1 FROM tasks WHERE parent_id = ?', taskId)) {
    throw new HttpError(400, 'this task is an umbrella for its subtasks: start them instead');
  }

  // null now means Dynamic - no predefined stage sequence - rather than "fall
  // back to the project's default workflow"; see dynamicWorkflow.ts.
  const workflowId = resolveWorkflowId(task.project_id, opts.workflow_id ?? task.workflow_id);

  const wfRow = workflowId
    ? one<WorkflowRow>('SELECT * FROM workflows WHERE id = ? AND project_id = ?', workflowId, task.project_id)
    : null;
  const wf = wfRow ? parseJson<WorkflowDef | null>(wfRow.definition, null) : dynamicWorkflow();

  if (targetOf(wf) === 'video') await ensureVideoWorkspace(task.project_id);
  const repoIds = resolveStartRepos(task, wf, opts);

  return runner.startTaskForRepos(task.id, workflowId, repoIds, userId);
}

// Checked before a task exists at all, so "create and start in one press" can
// refuse before creating anything rather than leaving a task behind that can
// never start. Only project-wide facts are available at this point - a task's
// own workflow/repo choices do not exist yet - so this only checks that an
// explicit workflow_id, if any, actually belongs to the project (a missing one
// runs Dynamic, which always works) and that the project has a repo at all;
// startTask() above still applies the fuller precedence once the task exists.
// A workflow that targets video needs no repository: startTask() scaffolds the
// video workspace itself.
export function startPreconditions(projectId: number, workflowId?: number | null): void {
  const id = resolveWorkflowId(projectId, workflowId);
  if (id != null) {
    const row = one<Pick<WorkflowRow, 'definition'>>('SELECT definition FROM workflows WHERE id = ?', id);
    if (targetOf(parseJson<WorkflowDef | null>(row?.definition ?? null, null)) === 'video') return;
  }
  const repo = one<Pick<RepoRow, 'id'>>('SELECT id FROM repos WHERE project_id = ? ORDER BY id LIMIT 1', projectId);
  if (!repo) throw new HttpError(400, 'this project has no repository yet');
}
