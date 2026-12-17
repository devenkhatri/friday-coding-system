import type { SQLInputValue } from 'node:sqlite';
import { many, one, run as dbRun } from '../db.js';
import * as planLimits from './planLimits.js';

// Media spend, per provider, project and day, is read from media_jobs by the media
// service and served beside the agent spend below (routes/system.ts, /usage/media).
export { getMediaUsage } from './media/spend.js';
import type { ClaudeUsage, ProjectUsage, ProjectUsageRow } from '@friday/shared';

// Agents run through this machine's claude CLI login, not a metered API key, so there is
// no billing or token API to ask. What the CLI does report back is the cost of every turn
// (services/claude.ts), which the runner and chat already accumulate into their own
// cost_usd columns - that recorded spend is this instance's real usage signal.
// Day scoping is approximate by nature: a run's cost is attributed to when it started and
// a chat session's to when it was last active, since neither table stores per-turn rows.
// Spend alone has no ceiling to measure against, so plan_limits carries the other half:
// how full that login's subscription buckets are, straight from Anthropic (services/planLimits.ts).

// Adds the agent turns one call used to the run it was charged to, beside the cost
// the same call adds to runs.cost_usd. A feature's turn budget sums these
// (services/autopilotBreaker.ts).
export function chargeTurns(runId: number, turns: number | undefined): void {
  if (turns && turns > 0) dbRun('UPDATE runs SET turns = turns + ? WHERE id = ?', turns, runId);
}

function localMidnightIso(): string {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  return midnight.toISOString();
}

function daysAgoIso(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString();
}

export async function getUsage(): Promise<ClaudeUsage> {
  const since = localMidnightIso();
  const sum = (sql: string, ...params: SQLInputValue[]) => one<{ n: number; cost: number }>(sql, ...params)!;

  const runsTotal = sum('SELECT COUNT(*) n, COALESCE(SUM(cost_usd), 0) cost FROM runs');
  const runsToday = sum('SELECT COUNT(*) n, COALESCE(SUM(cost_usd), 0) cost FROM runs WHERE started_at >= ?', since);
  const chatsTotal = sum('SELECT COUNT(*) n, COALESCE(SUM(cost_usd), 0) cost FROM chat_sessions');
  const chatsToday = sum(
    'SELECT COUNT(*) n, COALESCE(SUM(cost_usd), 0) cost FROM chat_sessions WHERE updated_at >= ?',
    since,
  );

  return {
    since,
    active_runs: one<{ n: number }>(`SELECT COUNT(*) n FROM runs WHERE status IN ('running','waiting')`)!.n,
    today: { cost_usd: runsToday.cost + chatsToday.cost, runs: runsToday.n, chats: chatsToday.n },
    total: { cost_usd: runsTotal.cost + chatsTotal.cost, runs: runsTotal.n, chats: chatsTotal.n },
    plan_limits: await planLimits.getPlanLimits(),
  };
}

interface ProjectAgg {
  project_id: number;
  today: number;
  week: number;
  month: number;
  total: number;
}

// Per-project spend for the Usage tab's table: today, the trailing 7 and 30 days, and
// all time, from the same two cost_usd columns getUsage() reads, grouped by project
// instead of summed across the instance. Every project appears, including one that has
// never spent anything, so the table reads as a full roster rather than a leaderboard
// that silently drops the quiet ones.
export function getProjectUsage(): ProjectUsage {
  const since = localMidnightIso();
  const since_7d = daysAgoIso(7);
  const since_30d = daysAgoIso(30);

  const runAgg = many<ProjectAgg & { n: number }>(
    `SELECT project_id,
       COUNT(*) n,
       COALESCE(SUM(CASE WHEN started_at >= ? THEN cost_usd ELSE 0 END), 0) today,
       COALESCE(SUM(CASE WHEN started_at >= ? THEN cost_usd ELSE 0 END), 0) week,
       COALESCE(SUM(CASE WHEN started_at >= ? THEN cost_usd ELSE 0 END), 0) month,
       COALESCE(SUM(cost_usd), 0) total
     FROM runs
     GROUP BY project_id`,
    since,
    since_7d,
    since_30d,
  );
  const chatAgg = many<ProjectAgg>(
    `SELECT project_id,
       COALESCE(SUM(CASE WHEN updated_at >= ? THEN cost_usd ELSE 0 END), 0) today,
       COALESCE(SUM(CASE WHEN updated_at >= ? THEN cost_usd ELSE 0 END), 0) week,
       COALESCE(SUM(CASE WHEN updated_at >= ? THEN cost_usd ELSE 0 END), 0) month,
       COALESCE(SUM(cost_usd), 0) total
     FROM chat_sessions
     GROUP BY project_id`,
    since,
    since_7d,
    since_30d,
  );

  const byProject = new Map<number, { today: number; week: number; month: number; total: number; runs: number }>();
  for (const r of runAgg) {
    byProject.set(r.project_id, { today: r.today, week: r.week, month: r.month, total: r.total, runs: r.n });
  }
  for (const c of chatAgg) {
    const cur = byProject.get(c.project_id) ?? { today: 0, week: 0, month: 0, total: 0, runs: 0 };
    cur.today += c.today;
    cur.week += c.week;
    cur.month += c.month;
    cur.total += c.total;
    byProject.set(c.project_id, cur);
  }

  const projects = many<{ id: number; name: string }>('SELECT id, name FROM projects');
  const rows: ProjectUsageRow[] = projects.map(p => {
    const agg = byProject.get(p.id) ?? { today: 0, week: 0, month: 0, total: 0, runs: 0 };
    return {
      project_id: p.id,
      project_name: p.name,
      today_usd: agg.today,
      week_usd: agg.week,
      month_usd: agg.month,
      total_usd: agg.total,
      runs_total: agg.runs,
    };
  });
  rows.sort((a, b) => b.total_usd - a.total_usd);

  return { since_7d, since_30d, projects: rows };
}
