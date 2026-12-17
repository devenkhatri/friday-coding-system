import { one, many, parseJson } from '../db.js';
import { publicUser } from '../auth.js';
import type { ProjectRow, QuestionRow, RunRow, TaskActivityRow, UserRow } from '../db/rows.js';
import { taskTarget } from './workflowTarget.js';
import { isParkedLead } from './runner/state.js';
import { OPEN_QUESTION_SQL } from './runner/questions.js';
import type {
  DashboardActivity,
  DashboardFailure,
  DashboardHealth,
  DashboardPayload,
  DashboardProject,
  DashboardReviewItem,
  DashboardRun,
  DashboardStats,
  StageState,
  StoppedStage,
  WaitingQuestion,
} from '@friday/shared';
import { getCachedDoctor } from './doctor.js';
import { listWaitingDrafts } from './improve.js';

// Everything the landing page shows, in one query pass.
//
// The one rule this file lives by: nothing here may leak a project the caller is
// not a member of. Rather than fetching broadly and filtering in JS, every query
// takes the caller's accessible project ids as an IN list, so the database never
// hands back a row the person cannot see. accessibleProjects() below is the
// single place that decides what that set is, and it matches auth.projectRole:
// an owner or instance admin sees every project, everyone else sees the projects
// they hold a project_members row for.

// How much of each list the payload carries. The dashboard is a glance, not an
// archive - a person who needs the whole list opens the project board.
const RUNNING_CAP = 20;
const REVIEW_CAP = 20;
const FAILED_CAP = 10;
const ACTIVITY_CAP = 25;

/** The task's 1-indexed number within its project, computed exactly as the board does. */
const TASK_NUMBER_SQL = '(SELECT COUNT(*) FROM tasks t2 WHERE t2.project_id = t.project_id AND t2.id <= t.id)';

/** As much of the signed-in user as the dashboard needs: who they are, and their instance role. */
export type DashboardUser = { id: number; role: string };

function accessibleProjects(user: DashboardUser): ProjectRow[] {
  if (user.role === 'owner' || user.role === 'admin') return many<ProjectRow>('SELECT * FROM projects ORDER BY name');
  return many<ProjectRow>(
    `SELECT p.* FROM projects p JOIN project_members m ON m.project_id = p.id WHERE m.user_id = ? ORDER BY p.name`,
    user.id,
  );
}

/** `?, ?, ?` for an IN list. Never called with an empty array - getDashboard returns early. */
const placeholders = (ids: number[]): string => ids.map(() => '?').join(',');

/** Midnight this morning in the server's own timezone, as the UTC ISO strings the columns hold. */
function localMidnightIso(): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

/** The first line of a run's error, short enough to sit on one dashboard row. */
function errorHeadline(error: string | null): string {
  if (!error) return '';
  return error.split('\n')[0].trim().slice(0, 200);
}

// ---------- projects ----------

interface ProjectTallies {
  open_prs: Map<number, number>;
  running: Map<number, number>;
  failed: Map<number, number>;
  drafting: Map<number, number>;
}

function tallyByProject(sql: string, ids: number[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const row of many<{ project_id: number; c: number }>(sql, ...ids)) out.set(row.project_id, row.c);
  return out;
}

function projectTallies(ids: number[]): ProjectTallies {
  const inList = placeholders(ids);
  return {
    // A run's status is never 'review' - the *task* goes to 'review' when a run
    // finishes - so an open PR is a task awaiting review that one of its runs
    // pushed a pull request for.
    open_prs: tallyByProject(
      `SELECT t.project_id, COUNT(*) c FROM tasks t
         WHERE t.status = 'review' AND t.project_id IN (${inList})
           AND EXISTS (SELECT 1 FROM runs r WHERE r.task_id = t.id AND r.pr_url IS NOT NULL)
         GROUP BY t.project_id`,
      ids,
    ),
    running: tallyByProject(
      `SELECT r.project_id, COUNT(*) c FROM runs r
         WHERE r.status IN ('running', 'waiting') AND r.project_id IN (${inList})
         GROUP BY r.project_id`,
      ids,
    ),
    failed: tallyByProject(
      `SELECT r.project_id, COUNT(*) c FROM runs r JOIN tasks t ON t.id = r.task_id
         WHERE r.status = 'failed' AND t.status != 'done' AND r.project_id IN (${inList})
         GROUP BY r.project_id`,
      ids,
    ),
    // A draft the agent is still writing: not `ready` or `error` yet, so it has
    // no task row and shows up in no other count here. listWaitingDrafts (in
    // services/improve.ts) is the ready/error counterpart - this must never
    // overlap it, or a draft would double up on the dashboard.
    drafting: tallyByProject(
      `SELECT d.project_id, COUNT(*) c FROM task_drafts d
         WHERE d.status NOT IN ('ready', 'error') AND d.project_id IN (${inList})
         GROUP BY d.project_id`,
      ids,
    ),
  };
}

function dashboardProjects(rows: ProjectRow[], tallies: ProjectTallies): DashboardProject[] {
  return rows.map(p => {
    const counts: Record<string, number> = {};
    for (const row of many<{ status: string; c: number }>(
      'SELECT status, COUNT(*) c FROM tasks WHERE project_id = ? GROUP BY status',
      p.id,
    )) {
      counts[row.status] = row.c;
    }
    const members = many<UserRow>(
      `SELECT u.* FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = ?`,
      p.id,
    ).map(publicUser);
    const lastActivity =
      one<{ t: string | null }>(
        `SELECT MAX(created_at) t FROM task_activity WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)`,
        p.id,
      )?.t ?? p.created_at;
    return {
      id: p.id,
      name: p.name,
      counts,
      members,
      last_activity: lastActivity,
      open_prs: tallies.open_prs.get(p.id) ?? 0,
      running: tallies.running.get(p.id) ?? 0,
      failed: tallies.failed.get(p.id) ?? 0,
      drafting: tallies.drafting.get(p.id) ?? 0,
    };
  });
}

// ---------- the lists ----------

type WaitingRow = Pick<QuestionRow, 'id' | 'question' | 'kind' | 'options' | 'created_at' | 'stage_id'> & {
  stages: string;
  task_id: number;
  task_title: string;
  project_id: number;
  project_name: string;
  project_prefix: string | null;
  task_number: number;
};

// Only questions a person actually owns: one the counter agent is deciding on
// an Autopilot task (a decisions row still 'pending', services/runner/
// autopilot.ts) stops nothing until the agent parks it - which is exactly when
// the pending row settles and the question appears here.
function waitingQuestions(ids: number[]): WaitingQuestion[] {
  return many<WaitingRow>(
    `SELECT q.id, q.question, q.kind, q.options, q.created_at, q.stage_id, r.stages, t.id AS task_id, t.title AS task_title,
        p.id AS project_id, p.name AS project_name, p.prefix AS project_prefix,
        ${TASK_NUMBER_SQL} AS task_number
      FROM questions q JOIN runs r ON r.id = q.run_id JOIN tasks t ON t.id = q.task_id JOIN projects p ON p.id = t.project_id
      WHERE ${OPEN_QUESTION_SQL} AND t.project_id IN (${placeholders(ids)})
        AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.question_id = q.id AND d.verdict = 'pending')
      ORDER BY q.created_at DESC`,
    ...ids,
  ).map(({ stages, ...q }) => ({
    ...q,
    options: parseJson<string[]>(q.options, []),
    stage_title:
      parseJson<Array<{ id: string; title: string }>>(stages, []).find(s => s.id === q.stage_id)?.title ?? '',
    target: taskTarget(q.task_id),
  }));
}

// Which runs could be carrying a stage somebody stopped. No SQL predicate can
// see into the stage array - it is a JSON column - so the LIKE narrows the rows
// worth loading and parsing decides. A stop parks its run as 'waiting', but a
// still-'running' row is read too: a run's own status is about the run, and a
// stopped stage waits on a person either way.
const MAYBE_STOPPED_SQL = `r.status IN ('running','waiting') AND r.stages LIKE '%"stopped"%'`;

// Stages stopped by hand (docs/task-chat-plan.md, decision 12).
function stoppedStages(ids: number[]): StoppedStage[] {
  return many<Omit<StoppedStage, 'stage_title'> & { stages: string }>(
    `SELECT r.id AS run_id, r.task_id, ${TASK_NUMBER_SQL} AS task_number, t.title AS task_title,
        p.id AS project_id, p.name AS project_name, p.prefix AS project_prefix, r.stages
      FROM runs r JOIN tasks t ON t.id = r.task_id JOIN projects p ON p.id = r.project_id
      WHERE ${MAYBE_STOPPED_SQL} AND r.project_id IN (${placeholders(ids)})
      ORDER BY r.id DESC`,
    ...ids,
  ).flatMap(({ stages, ...row }) => {
    const stopped = parseJson<StageState[]>(stages, []).find(s => s.status === 'stopped');
    return stopped ? [{ ...row, stage_title: stopped.title }] : [];
  });
}

type RunningRow = Omit<DashboardRun, 'stage_id' | 'stage_count' | 'status'> & { stages: string; status: string };

function runningRuns(ids: number[]): DashboardRun[] {
  return many<RunningRow>(
    `SELECT r.id, r.task_id, r.workflow_name, r.status, r.stage_index, r.stages, r.started_at, r.cost_usd,
        t.title AS task_title, p.id AS project_id, p.name AS project_name, p.prefix AS project_prefix,
        ${TASK_NUMBER_SQL} AS task_number
      FROM runs r JOIN tasks t ON t.id = r.task_id JOIN projects p ON p.id = r.project_id
      WHERE r.status IN ('running', 'waiting') AND r.project_id IN (${placeholders(ids)})
      ORDER BY r.started_at DESC, r.id DESC LIMIT ${RUNNING_CAP}`,
    ...ids,
  ).map(({ stages, status, ...r }) => {
    const parsed = parseJson<StageState[]>(stages, []);
    return {
      ...r,
      stage_id: parsed[r.stage_index]?.id ?? '',
      stage_count: parsed.length,
      // The WHERE clause is what narrows the column to these two.
      status: status as DashboardRun['status'],
    };
  });
}

type ReviewRow = Omit<DashboardReviewItem, 'since'> & {
  last_finished_at: string | null;
  updated_at: string | null;
  created_at: string;
};

function reviewItems(ids: number[]): DashboardReviewItem[] {
  return many<ReviewRow>(
    `SELECT t.id AS task_id, t.title AS task_title, t.updated_at, t.created_at,
        p.id AS project_id, p.name AS project_name, p.prefix AS project_prefix,
        ${TASK_NUMBER_SQL} AS task_number,
        (SELECT r.pr_url FROM runs r WHERE r.task_id = t.id AND r.pr_url IS NOT NULL
           ORDER BY r.id DESC LIMIT 1) AS pr_url,
        (SELECT r.finished_at FROM runs r WHERE r.task_id = t.id AND r.finished_at IS NOT NULL
           ORDER BY r.id DESC LIMIT 1) AS last_finished_at
      FROM tasks t JOIN projects p ON p.id = t.project_id
      WHERE t.status = 'review' AND t.project_id IN (${placeholders(ids)})
      ORDER BY COALESCE((SELECT r.finished_at FROM runs r WHERE r.task_id = t.id AND r.finished_at IS NOT NULL
           ORDER BY r.id DESC LIMIT 1), t.updated_at, t.created_at) DESC, t.id DESC
      LIMIT ${REVIEW_CAP}`,
    ...ids,
  ).map(({ last_finished_at, updated_at, created_at, ...t }) => ({
    ...t,
    since: last_finished_at ?? updated_at ?? created_at,
  }));
}

type FailedRow = Omit<DashboardFailure, 'error' | 'incident_open'> & { error: string | null; open_incidents: number };

function failedRuns(ids: number[]): DashboardFailure[] {
  return many<FailedRow>(
    `SELECT r.id AS run_id, r.task_id, r.workflow_name, r.error, r.finished_at,
        t.title AS task_title, p.id AS project_id, p.name AS project_name, p.prefix AS project_prefix,
        ${TASK_NUMBER_SQL} AS task_number,
        (SELECT COUNT(*) FROM incidents i WHERE i.run_id = r.id AND i.resolved_at IS NULL) AS open_incidents
      FROM runs r JOIN tasks t ON t.id = r.task_id JOIN projects p ON p.id = r.project_id
      WHERE r.status = 'failed' AND t.status != 'done' AND r.project_id IN (${placeholders(ids)})
      ORDER BY COALESCE(r.finished_at, r.started_at) DESC, r.id DESC LIMIT ${FAILED_CAP}`,
    ...ids,
  ).map(({ error, open_incidents, ...r }) => ({
    ...r,
    error: errorHeadline(error),
    incident_open: open_incidents > 0,
  }));
}

type ActivityRow = TaskActivityRow & {
  user_name: string | null;
  task_number: number;
  task_title: string;
  project_id: number;
  project_name: string;
  project_prefix: string | null;
};

function recentActivity(ids: number[]): DashboardActivity[] {
  return many<ActivityRow>(
    `SELECT a.id, a.task_id, a.user_id, a.type, a.data, a.created_at, u.name AS user_name,
        t.title AS task_title, p.id AS project_id, p.name AS project_name, p.prefix AS project_prefix,
        ${TASK_NUMBER_SQL} AS task_number
      FROM task_activity a JOIN tasks t ON t.id = a.task_id JOIN projects p ON p.id = t.project_id
        LEFT JOIN users u ON u.id = a.user_id
      WHERE t.project_id IN (${placeholders(ids)})
      ORDER BY a.id DESC LIMIT ${ACTIVITY_CAP}`,
    ...ids,
  ).map(a => ({ ...a, data: parseJson<Record<string, unknown>>(a.data, {}) }));
}

function stats(ids: number[]): DashboardStats {
  const inList = placeholders(ids);
  const count = (sql: string, ...extra: (string | number)[]): number =>
    one<{ c: number }>(sql, ...ids, ...extra)?.c ?? 0;
  // A lead parked at a repository block, or mid a retarget round, keeps
  // reading 'running' on its own row while no agent is actually doing
  // anything for it - the same fact services/scheduler.ts's kick() reads
  // isParkedLead for, so "Running now" does not count an agent that is not
  // there. A raw COUNT can't tell the difference, so this loads the rows.
  const runningRows = many<Pick<RunRow, 'scope' | 'stage_index' | 'workflow_def' | 'stages'>>(
    `SELECT scope, stage_index, workflow_def, stages FROM runs WHERE status = 'running' AND project_id IN (${inList})`,
    ...ids,
  );
  return {
    running: runningRows.filter(r => !isParkedLead(r)).length,
    // Waiting on a person: a run parked on a question, plus a run carrying a
    // stage somebody stopped (docs/task-chat-plan.md, decision 12). A stop parks
    // its own run, so those are already in the first count; the second term is
    // for a run still reading 'running' with a stopped stage in it, counted from
    // the rows loaded above rather than with a query of its own.
    waiting:
      count(`SELECT COUNT(*) c FROM runs r WHERE r.status = 'waiting' AND r.project_id IN (${inList})`) +
      runningRows.filter(r => parseJson<StageState[]>(r.stages, []).some(s => s.status === 'stopped')).length,
    review: count(`SELECT COUNT(*) c FROM tasks t WHERE t.status = 'review' AND t.project_id IN (${inList})`),
    failed: count(
      `SELECT COUNT(*) c FROM runs r JOIN tasks t ON t.id = r.task_id
         WHERE r.status = 'failed' AND t.status != 'done' AND r.project_id IN (${inList})`,
    ),
    // "Done today" reads the task row itself rather than hunting the task_activity
    // entry that moved it: tasks.updated_at is written on every status change (see
    // runner/finalize.ts and routes/tasks.ts), so for a task now in 'done' it is
    // the moment it reached 'done' unless something edited the task afterwards.
    // That is one indexed comparison instead of a correlated scan of the activity
    // log, and it is truthful about what it measures: a done task touched today.
    done_today: count(
      `SELECT COUNT(*) c FROM tasks t
         WHERE t.status = 'done' AND t.project_id IN (${inList}) AND COALESCE(t.updated_at, t.created_at) >= ?`,
      localMidnightIso(),
    ),
  };
}

// ---------- the payload ----------

const EMPTY_STATS: DashboardStats = { running: 0, waiting: 0, review: 0, failed: 0, done_today: 0 };

// The doctor's verdict is about the machine Friday runs on, not about any one
// project, so only someone who can act on it - an instance admin - is told. Reading
// the cache is free; the checks themselves run at boot and on a timer (services/doctor.ts).
function instanceHealth(user: DashboardUser): DashboardHealth | undefined {
  if (user.role !== 'owner' && user.role !== 'admin') return undefined;
  const report = getCachedDoctor();
  return { ok: report.ok, checked_at: report.checked_at, problems: report.checks.filter(c => !c.ok) };
}

export function getDashboard(user: DashboardUser): DashboardPayload {
  const health = instanceHealth(user);
  const projectRows = accessibleProjects(user);
  const ids = projectRows.map(p => p.id);
  if (!ids.length) {
    return {
      projects: [],
      waiting: [],
      stopped_stages: [],
      drafts: [],
      running: [],
      review: [],
      failed: [],
      activity: [],
      stats: EMPTY_STATS,
      ...(health ? { health } : {}),
    };
  }
  return {
    projects: dashboardProjects(projectRows, projectTallies(ids)),
    waiting: waitingQuestions(ids),
    stopped_stages: stoppedStages(ids),
    drafts: listWaitingDrafts(ids),
    running: runningRuns(ids),
    review: reviewItems(ids),
    failed: failedRuns(ids),
    activity: recentActivity(ids),
    stats: stats(ids),
    ...(health ? { health } : {}),
  };
}
