import { one, insert, update, parseJson } from '../../db.js';
import { noteOutcome } from '../autopilotBreaker.js';
import type { TaskRow, ProjectRow, RepoRow } from '../../db/rows.js';
import * as codeMap from '../codeMap.js';
import * as gitops from '../gitops.js';
import * as ghIdentity from '../githubIdentity.js';
import * as learning from '../learning.js';
import * as push from '../push.js';
import * as reflection from '../reflection.js';
import { type WorkflowDef } from '../../workflow-schema.js';
import { bus, emitState } from '../../sse.js';
import { nowIso, truncate, errorMessage } from '../../util.js';
import { taskNumber, displayId } from '../tasks.js';
import { targetOf } from '../workflowTarget.js';
import { taskPrs, type TaskPr } from '../repos.js';
import { activity, getRun, getStages, reflectionModel, runNumber, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';
import { actingAs, forgetRun } from './live.js';
import { evidenceSection } from './prompts.js';
import { expireHeldMessages } from './interventions.js';
import { settleFollowUps } from './followups.js';
import { childSettled } from './lead.js';
import { recordHandoff } from '../handoffs.js';
import { settleLeftoverMerge, syncWithBase, type SyncResult } from './finalizeSync.js';
import * as autoMerge from '../autoMerge.js';

// What a run does once every stage is behind it: settle the worktree, commit,
// push, open or update the PR, write the summary the human reads, and feed the
// learning loop.

// docs/product-tasks-plan.md, Phase 4c: a task with more than one PR open at
// once (the children of a lead, or a plain multi-repo task) gets a shared
// section in every PR body naming the whole set, in the order Merge All will
// take them - repos.mergeOrder's dependency order on repos.consumes - and
// which one this is. A task with only one PR open so far gets no section at
// all: there is nothing yet to coordinate.
const CROSS_REPO_HEADING = '## Part of a change across repositories';

const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
function ordinal(i: number): string {
  return ORDINALS[i] ?? `${i + 1}th`;
}

// codeMap/index.js has no reason to export RunRefreshResult on its own (only
// refreshForRun's callers need the shape), so it is read off the function
// itself rather than adding an export to a module this plan keeps untouched.
type MapRefreshResult = Awaited<ReturnType<typeof codeMap.refreshForRun>>;

// Round two, step 3 (docs/code-map-plan.md): the PR body names what its own
// map refresh did, so a reviewer sees at a glance whether the map is caught up
// or still owes a file - never in the summary comment, which already gets a
// "Code map refreshed: ..." note line from refreshForRun itself. No section at
// all when the repository has no map, or the refresh found nothing stale.
export function codeMapSection(result: MapRefreshResult): string {
  if (!result.refreshed.length && !result.stale.length) return '';
  const lines = ['## Code map'];
  if (result.refreshed.length) lines.push(`Refreshed by this PR: ${result.refreshed.join(', ')}`);
  if (result.stale.length) {
    lines.push(`Still stale, refresh it after merging: ${result.stale.join(', ')}`);
    if (result.error) lines.push(result.error);
  }
  return lines.join('\n\n');
}

function crossRepoSection(prs: TaskPr[], repoId: number): string {
  if (prs.length < 2) return '';
  const mine = prs.findIndex(p => p.repo_id === repoId);
  return [
    CROSS_REPO_HEADING,
    '',
    'This change touches more than one repository. Merge these pull requests in this order:',
    '',
    ...prs.map((p, i) => `- **${p.repo_name}**: ${p.pr_url} - merge ${ordinal(i)}`),
    '',
    mine >= 0 ? `This is the ${ordinal(mine)} pull request to merge.` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

// `gh pr edit` replaces the whole body, so refreshing the section has to keep
// whatever the rest of the body already said (the run summary, the evidence
// section) and only ever replace its own part - never lose the rest to a
// stale or missing copy of the heading.
function withCrossRepoSection(body: string, section: string): string {
  const idx = body.indexOf(CROSS_REPO_HEADING);
  const base = (idx >= 0 ? body.slice(0, idx) : body).replace(/\n+$/, '');
  return section ? `${base}\n\n${section}\n` : `${base}\n`;
}

// Keeps every PR of a task in step once this run's own PR exists (freshly
// opened, or already open from a rerun that reused the branch): this PR's
// body, and every earlier sibling PR that already exists, all get the same
// section - because PRs open one repository at a time, an earlier one has no
// way to learn about a later sibling except by being told again here. Every
// edit is independent and best-effort: a body Friday can no longer change
// (the PR was closed, gh cannot reach GitHub right now) is a note on this
// run, never a failed finalize - the branch and this run's own PR already
// stand either way.
async function syncCrossRepoSections(
  run: RunRow,
  task: TaskRow,
  identity: ghIdentity.Identity,
  noteLines: string[],
): Promise<void> {
  const prs = taskPrs(task.id, run.project_id);
  if (prs.length < 2) return;
  for (const p of prs) {
    try {
      const current = await gitops.prBody(p.repo_path, p.pr_url, identity.token);
      if (current == null) throw new Error('could not read the current PR body');
      const next = withCrossRepoSection(current, crossRepoSection(prs, p.repo_id));
      if (next !== current) await gitops.editPrBody(p.repo_path, p.pr_url, next, identity.token);
    } catch (err) {
      const msg = `Could not update the "${p.repo_name}" pull request with the cross-repository section: ${truncate(errorMessage(err), 200)}.`;
      noteLines.push(msg);
      emitRunEvent(run, { type: 'note', text: msg });
    }
  }
}

// Friday's own commit: everything the run produced, in one commit on the task
// branch. Called before the base branch is merged in (nothing can be merged
// into a dirty worktree) and again after it, since the sync stage may have left
// work of its own uncommitted. Committing nothing is not a failure - commitAll
// says so by returning false.
async function commitRun(
  run: RunRow,
  wf: WorkflowDef,
  task: TaskRow,
  taskRef: string,
  author: gitops.Author | null,
): Promise<boolean> {
  if (wf.finalize?.commit === false) return false;
  const committed = await gitops.commitAll(
    run.worktree,
    `${task.title}\n\nFriday task ${taskRef}, workflow "${wf.name}".`,
    author,
  );
  if (committed)
    emitRunEvent(run, {
      type: 'note',
      text: `Changes committed${author ? ` as ${author.name} <${author.email}>` : ''}.`,
    });
  return committed;
}

// The branch leaves Friday here: a push and a PR unless the workflow or the
// repo says otherwise. Every failure along the way is a note on the ticket,
// never a failed run: the work is on the branch either way.
async function publishBranch(
  runId: number,
  run: RunRow,
  wf: WorkflowDef,
  task: TaskRow,
  repo: RepoRow,
  project: ProjectRow,
  taskRef: string,
  identity: ghIdentity.Identity,
  author: gitops.Author | null,
  noteLines: string[],
  alreadyCommitted: boolean,
  mapResult: MapRefreshResult,
): Promise<void> {
  const committed = (await commitRun(run, wf, task, taskRef, author)) || alreadyCommitted;
  const ahead = await gitops.aheadCount(run.worktree, run.base_branch!);
  if (ahead === 0 && !committed) {
    noteLines.push('No changes were produced by this run.');
    return;
  }
  if (wf.finalize?.pr === 'skip' || !(await gitops.hasRemote(repo.path))) {
    noteLines.push(`Branch ${run.branch} is ready locally (no remote or PR skipped). Review the diff on the ticket.`);
    return;
  }
  try {
    // A project pinned to an account gh no longer holds must not quietly push
    // as whoever is active instead; the branch stays local and says why.
    const unresolved = ghIdentity.unresolvedNote(project, identity);
    if (unresolved) throw new Error(unresolved);
    await gitops.push(run.worktree, run.branch, identity.token);
    emitRunEvent(run, {
      type: 'note',
      text: `Pushed ${run.branch} to origin${identity.login ? ` as ${identity.login}` : ''}.`,
    });
    // Reruns and follow-ups reuse the branch; if its PR already exists,
    // the push just updated it - record the same URL instead of failing a
    // duplicate create.
    let url = await gitops.prUrlForBranch(run.worktree, run.branch, identity.token);
    if (url) {
      emitRunEvent(run, { type: 'note', text: `Existing PR updated: ${url}` });
    } else {
      const stages = getStages(getRun(runId)!);
      const stageSummaries = stages
        .filter(s => s.summary)
        .map(s => `- **${s.title}**: ${s.summary}`)
        .join('\n');
      const body = [
        task.description?.trim() ?? '',
        '',
        '## Run summary',
        stageSummaries,
        '',
        evidenceSection(task.id, run.project_id),
        '',
        codeMapSection(mapResult),
        '',
        `Friday task ${taskRef}, workflow "${wf.name}".`,
        '',
        'Created by Friday AI.',
      ]
        .filter(Boolean)
        .join('\n');
      url = await gitops.createPr(
        run.worktree,
        { title: task.title, body, base: run.base_branch!, head: run.branch },
        identity.token,
      );
      activity(task.id, null, 'pr_created', { url, as: identity.login });
      emitRunEvent(run, {
        type: 'note',
        text: `PR created${identity.login ? ` as ${identity.login}` : ''}: ${url}`,
      });
    }
    update('runs', runId, { pr_url: url });
    // Now that this run's own PR exists (freshly opened, or already open from
    // a rerun), fold the cross-repository section into it and into every
    // sibling PR of the same task that already exists.
    await syncCrossRepoSections(run, task, identity, noteLines);
  } catch (err) {
    const msg = errorMessage(err);
    noteLines.push(`PR step failed (branch is still available locally): ${truncate(msg, 300)}`);
    emitRunEvent(run, { type: 'note', text: `PR step failed: ${truncate(msg, 300)}` });
  }
}

// Every PR the task has opened so far, one line per repository once there is
// more than one, plus the order Merge All (and every PR body's own section)
// will take them - repos.mergeOrder's dependency order on repos.consumes. A
// task with a single PR keeps the plain "PR: <url>" line it always had.
function prSummaryLines(taskId: number, projectId: number): string[] {
  const prs = taskPrs(taskId, projectId);
  if (!prs.length) return [];
  if (prs.length === 1) return [`PR: ${prs[0].pr_url}`];
  return [
    ...prs.map(p => `PR (${p.repo_name}): ${p.pr_url}`),
    `Merge in this order: ${prs.map(p => p.repo_name).join(', ')}.`,
  ];
}

// The summary comment, the activity entry and the freed slot - the same three
// for a run that finished beside its siblings and for the last one standing.
function announceRunDone(runId: number, run: RunRow, task: TaskRow, heading: string, noteLines: string[]): void {
  const stages = getStages(run);
  const summary = [
    heading,
    ...stages.filter(s => s.summary).map(s => `${s.title}: ${truncate(s.summary, 300)}`),
    ...prSummaryLines(task.id, run.project_id),
    ...noteLines,
  ]
    .filter(Boolean)
    .join('\n\n');
  insert('comments', { task_id: task.id, kind: 'friday', user_id: null, body: summary, created_at: nowIso() });
  activity(task.id, null, 'run_done', { run_id: runId, pr_url: run.pr_url });
  // task_title and started_by so a listener that only hears the stream - the voice
  // assistant's proactive announcer - can name the ticket and tell whether the
  // person it is talking to is the one who started it.
  emitRunEvent(run, { type: 'run_done', pr_url: run.pr_url, task_title: task.title, started_by: run.started_by });
  bus.emit('slots', { project_id: run.project_id });
}

export async function finalize(runId: number): Promise<void> {
  let run = getRun(runId)!;
  if (run.scope === 'project') {
    // The lead has no repository, so it never commits or opens a PR of its own
    // - see concludeLead in lead.ts, which is what the lead-and-children model
    // routes a lead's own conclusion through instead.
    throw new Error(`finalize() must never be called with a lead run (run ${runId})`);
  }
  const wf = parseJson<WorkflowDef>(run.workflow_def, {} as WorkflowDef);
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', run.task_id)!;
  const repo = one<RepoRow>('SELECT * FROM repos WHERE id = ?', run.repo_id)!;
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', run.project_id)!;
  // The board's number, not tasks.id, so the commit and PR name the task the same
  // way a person reading them would look it up on the board.
  const taskRef = displayId(project.prefix, taskNumber(task.project_id, task.id));
  emitRunEvent(run, { type: 'finalize_start' });

  const noteLines: string[] = [];
  const { identity, author } = await actingAs(run);

  const unresolvedMerge = await settleLeftoverMerge(run, author, noteLines);

  // The base branch comes in here, between the last stage and the PR
  // (docs/workflow-simplification-plan.md, Phase 1a). The commit has to come
  // first - git will not merge into a dirty worktree - and a sync that parks on
  // a question leaves the run alive: the answer resumes it and brings it back
  // through finalize(). Nothing about the merge may fail the run, so a git
  // command that is missing or misbehaves is a note and the PR goes ahead from
  // the branch as it stands.
  let committed = false;
  let synced: SyncResult = 'continue';
  try {
    committed = await commitRun(run, wf, task, taskRef, author);
    synced = await syncWithBase({
      runId,
      wf,
      repo,
      token: identity.token,
      author,
      committed,
      unresolvedMerge,
      noteLines,
    });
  } catch (err) {
    emitRunEvent(run, {
      type: 'note',
      text: `Merging the base branch was skipped: ${truncate(errorMessage(err), 200)}`,
    });
  }
  if (synced === 'parked') return;
  run = getRun(runId)!;

  // Decision 4: the PR refreshes its own map. This sits after the base branch
  // is merged in (so the map is rewritten on top of main's version, not the
  // branch's stale one) and before publishBranch (so its own commit there
  // carries whatever the map agent wrote, and its PR body can say what the
  // refresh found). refreshForRun never throws.
  const mapResult = await codeMap.refreshForRun(run, noteLines);

  try {
    await publishBranch(
      runId,
      run,
      wf,
      task,
      repo,
      project,
      taskRef,
      identity,
      author,
      noteLines,
      committed,
      mapResult,
    );
  } catch (err) {
    noteLines.push(`Finalize hit an error: ${truncate(errorMessage(err), 300)}`);
  }

  try {
    const { stat } = await gitops.diffVsBase(run.worktree, run.base_branch!);
    update('runs', runId, { diff_stat: (stat.trim().split('\n').at(-1) ?? '').trim() });
  } catch {
    /* the stat line is cosmetic */
  }

  try {
    await reflection.runReflection(runId);
  } catch (err) {
    emitRunEvent(run, { type: 'note', text: `Reflection skipped: ${truncate(errorMessage(err), 200)}` });
  }

  run = getRun(runId)!;
  forgetRun(runId);
  // The run is over, so a stage it never reached never will: words still held
  // for one cannot be delivered (interventions.ts's expireHeldMessages).
  expireHeldMessages(run);
  update('runs', runId, { status: 'done', finished_at: nowIso() });

  // For multi-repo tasks there can be several concurrent runs. Only move the task to
  // 'review' and post the summary comment when this is the last one finishing.
  const otherActive = one<Pick<RunRow, 'id'>>(
    `SELECT id FROM runs WHERE task_id = ? AND id != ? AND status IN ('running','waiting')`,
    task.id,
    runId,
  );
  if (otherActive) {
    announceRunDone(
      runId,
      run,
      task,
      `Run #${runNumber(run)} complete for repo "${repo.name}" (workflow "${wf.name}").`,
      noteLines,
    );
    try {
      learning.settleRun(runId, !unresolvedMerge, { model: reflectionModel(run), emit: e => emitRunEvent(run, e) });
    } catch {
      /* non-fatal */
    }
    emitState({ project_id: run.project_id, task_id: run.task_id });
    // A repository run of a lead-driven task has now settled its block from
    // the lead's point of view - childSettled decides whether the block (and,
    // if this was the last one, the whole task) can move on. For an ordinary
    // multi-repo task with no lead this finds nothing to do.
    childSettled(runId);
    return;
  }

  concludeTask(runId, noteLines, unresolvedMerge);
}

// The tail every run's success shares: the task moves to review, the human
// reads one summary comment, follow-ups and the learning loop settle, and a
// push notification goes out. Shared by finalize() (a plain run, or the last
// one standing of an ordinary multi-repo task) and lead.ts's concludeLead (a
// lead, whose PRs are its children's, gathered into `noteLines` there).
export function concludeTask(runId: number, noteLines: string[] = [], unresolvedMerge = false): void {
  const run = getRun(runId)!;
  const wf = parseJson<WorkflowDef>(run.workflow_def, {} as WorkflowDef);
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', run.task_id)!;
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', run.project_id)!;
  const taskRef = displayId(project.prefix, taskNumber(task.project_id, task.id));

  // Almost every run ends with the task waiting on a reviewer. A run that
  // carries a resume_status was started against work already finished - the
  // evidence recording services/generateEvidence.ts starts for a 'done' task -
  // so it hands the task back the status it had instead of reopening a review
  // nobody asked for.
  const backTo = run.resume_status;
  // A video has no pull request to merge and no diff to read: the person already
  // approved the cut at Produce's gate, which is its review, so the run ending
  // is the task being done (docs/video-plan.md, "The flow we want", step 6).
  // A second "Approve, mark done" after that reads as the repository jargon a
  // person who has never seen one cannot answer. The worktree is left in place,
  // as a task in review keeps it, so a follow-up starts from it.
  const closesItself = !backTo && targetOf(wf) === 'video';
  update('tasks', task.id, { status: backTo ?? (closesItself ? 'done' : 'review'), updated_at: nowIso() });
  if (closesItself) activity(task.id, null, 'approved', { via: 'produce-gate' });
  announceRunDone(runId, run, task, `Run #${runNumber(run)} complete (workflow "${wf.name}").`, noteLines);
  // A run that left a merge unresolved did not actually apply its follow-up(s),
  // even though the run itself reached finalize - so it must not be reported to
  // the human, or to the learning loop, as a success.
  settleFollowUps(runId, !unresolvedMerge, task.id);
  // Success closes the loop: earlier failures on this task are paired with this
  // run as their fix, injected lessons gain confidence, and a run that stumbled
  // on the way gets a post-mortem while the fix is fresh.
  try {
    learning.settleRun(runId, !unresolvedMerge, { model: reflectionModel(run), emit: e => emitRunEvent(run, e) });
  } catch (err) {
    emitRunEvent(run, { type: 'note', text: `Learning skipped: ${truncate(errorMessage(err), 200)}` });
  }
  push.notifyProject(run.project_id, {
    title: backTo
      ? `Run finished · ${taskRef} ${truncate(task.title, 40)}`
      : `Ready for review · ${taskRef} ${truncate(task.title, 40)}`,
    body: run.pr_url ? `PR opened: ${run.pr_url}` : 'Run finished; the diff is on the ticket.',
    url: `/projects/${run.project_id}/board?task=${task.id}`,
    tag: `task-${task.id}`,
  });
  emitState({ project_id: run.project_id, task_id: run.task_id });
  // A child of an umbrella leaves a handoff in the feature's plan document for
  // the tasks after it. Detached and self-catching: it can never fail or delay
  // the conclusion, and a run that only restored a finished task's status
  // (an evidence recording) concluded nothing new to hand off.
  if (!backTo && task.parent_id) void recordHandoff(runId);
  // A task that reached Review is handed to auto-merge, which does nothing
  // unless the project has it on (services/autoMerge.ts). A run that handed the
  // task back its old status (backTo) never reopened a review, so it has none.
  if (!backTo) autoMerge.onReview(task.id);
  // A task that reached Review ends the circuit breaker's streak of failures.
  if (!backTo) noteOutcome(task.id, 'success');
}
