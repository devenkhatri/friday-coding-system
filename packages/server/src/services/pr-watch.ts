import { one, many, insert, update } from '../db.js';
import * as codeMap from './codeMap.js';
import * as gitops from './gitops.js';
import * as ghIdentity from './githubIdentity.js';
import * as runner from './runner.js';
import * as push from './push.js';
import { noteTaskDone } from './featureShipped.js';
import { ROOT } from '../env.js';
import { nowIso } from '../util.js';
import { emitState } from '../sse.js';
import { log } from '../log.js';

// Merging the PR on GitHub IS the approval - the board should notice on its
// own. Every 90s, tasks sitting in review with a PR get their state checked;
// a merged PR marks the task done and cleans its worktree, exactly like
// pressing Approve.

// gitops.prState answers null both for "GitHub says not merged" and for "could not
// ask" - no gh, no token, a network blip - and the sweep used to treat the second
// as the first, so a task simply never moved and nothing said why. These count
// consecutive failures per task and put one line on the timeline once it is clearly
// not a blip, then stay quiet until the check works again.
const failures = new Map<number, number>();
const FAILURES_BEFORE_REPORTING = 3;

// A task whose PR just merged: approve it, clean up its worktree, tell the
// project. Shared by the sweep above and Merge All (services/bulkMerge.ts),
// so a PR merged either way settles exactly the same.
export async function settleMerged(
  row: { task_id: number; title: string; project_id: number; pr_url: string },
  via: string = 'pr-merged',
): Promise<void> {
  update('tasks', row.task_id, { status: 'done', updated_at: nowIso() });
  insert('comments', {
    task_id: row.task_id,
    kind: 'friday',
    user_id: null,
    body: `The PR was merged on GitHub, so Friday marked this task done. ${row.pr_url}`,
    created_at: nowIso(),
  });
  runner.activity(row.task_id, null, 'approved', { auto: true, via, url: row.pr_url });
  await runner.cleanupTaskWorktree(row.task_id);
  // Decision 5: a merge Friday did not make is caught up on the base branch.
  // Fire and forget - afterMerge handles its own errors and reports through
  // the repository's own code_map row rather than this settle.
  codeMap.afterMerge(row.task_id);
  push.notifyProject(row.project_id, {
    title: `Merged and done · #${row.task_id}`,
    body: row.title,
    url: `/projects/${row.project_id}/board?task=${row.task_id}`,
    tag: `task-${row.task_id}`,
  });
  emitState({ project_id: row.project_id, task_id: row.task_id });
  // Last: the feature this task belongs to may be complete now (featureShipped.ts).
  noteTaskDone(row.task_id);
  log.info(`PR merged; task #${row.task_id} auto-approved.`);
}

async function sweep(): Promise<void> {
  const rows = many<{ task_id: number; title: string; project_id: number; pr_url: string }>(
    `SELECT t.id AS task_id, t.title, t.project_id, r.pr_url
     FROM tasks t
     JOIN (SELECT task_id, MAX(id) mid FROM runs WHERE pr_url IS NOT NULL GROUP BY task_id) x ON x.task_id = t.id
     JOIN runs r ON r.id = x.mid
     WHERE t.status = 'review'`,
  );
  // One token lookup per project rather than per task: a project with a dozen
  // open PRs would otherwise shell out to the CLI a dozen times a sweep.
  const tokens = new Map<number, string | null>();
  for (const row of rows) {
    if (!tokens.has(row.project_id)) {
      tokens.set(
        row.project_id,
        (await ghIdentity.writeIdentity(row.project_id, null).catch(() => null))?.token ?? null,
      );
    }
    const pr = await gitops.prState(ROOT, row.pr_url, tokens.get(row.project_id));
    if (pr === null) {
      const n = (failures.get(row.task_id) ?? 0) + 1;
      failures.set(row.task_id, n);
      if (n === FAILURES_BEFORE_REPORTING) {
        const login = tokens.get(row.project_id)
          ? ''
          : ' No GitHub account is resolved for this project, which is the usual cause.';
        runner.activity(row.task_id, null, 'pr_check_failed', { url: row.pr_url });
        insert('comments', {
          task_id: row.task_id,
          kind: 'friday',
          user_id: null,
          body: `Friday cannot read the state of ${row.pr_url}, so it will not notice if that PR is merged.${login} Check that the GitHub CLI is installed and that this project's account can see the repo.`,
          created_at: nowIso(),
        });
        emitState({ project_id: row.project_id, task_id: row.task_id });
      }
      continue;
    }
    failures.delete(row.task_id);
    if (pr.state !== 'MERGED') continue;
    await settleMerged(row);
  }
}

let timer: NodeJS.Timeout | null = null;

export function startSweep(): void {
  // Only meaningful when gh is available; sweep() fails soft per task otherwise.
  timer = setInterval(() => {
    sweep().catch(() => {
      /* the next sweep retries */
    });
  }, 90_000).unref();
  void one;
}

export function stopSweep(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
