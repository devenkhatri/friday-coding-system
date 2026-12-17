import type { MediaProjectSpend, MediaProviderSpend, MediaSpendRow, MediaUsage } from '@friday/shared';
import { many, one } from '../../db.js';

// Media spend as it is read back (docs/video-plan.md, Sub-project 4, "Cost
// everywhere it is read"): per run for the Runs tab, and per provider, project
// and day for Usage. Only finished jobs count, at what they cost: a cache hit
// or a failure is stored at zero.

// What each of a task's runs spent on media, keyed by run id.
export function mediaCostByRun(taskId: number): Map<number, number> {
  const rows = many<{ run_id: number; spent: number }>(
    `SELECT run_id, COALESCE(SUM(cost_usd), 0) AS spent
       FROM media_jobs WHERE task_id = ? AND run_id IS NOT NULL AND status = 'done' GROUP BY run_id`,
    taskId,
  );
  return new Map(rows.map(r => [r.run_id, r.spent]));
}

function daysAgoIso(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString();
}

function localMidnightIso(): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;

// The four spend windows over a jobs table aliased `j`, with the bound
// parameters in the order month, week, today.
const WINDOWS = `COUNT(*) AS jobs,
  COALESCE(SUM(j.cost_usd), 0) AS total_usd,
  COALESCE(SUM(CASE WHEN j.created_at >= ? THEN j.cost_usd ELSE 0 END), 0) AS month_usd,
  COALESCE(SUM(CASE WHEN j.created_at >= ? THEN j.cost_usd ELSE 0 END), 0) AS week_usd,
  COALESCE(SUM(CASE WHEN j.created_at >= ? THEN j.cost_usd ELSE 0 END), 0) AS today_usd`;

function tidy<T extends MediaSpendRow>(row: T): T {
  return {
    ...row,
    total_usd: round(row.total_usd),
    month_usd: round(row.month_usd),
    week_usd: round(row.week_usd),
    today_usd: round(row.today_usd),
  };
}

export function getMediaUsage(): MediaUsage {
  const month = daysAgoIso(30);
  const windows = [month, daysAgoIso(7), localMidnightIso()] as const;

  const totals = one<MediaSpendRow>(`SELECT ${WINDOWS} FROM media_jobs j WHERE j.status = 'done'`, ...windows)!;
  const by_provider = many<MediaProviderSpend>(
    `SELECT j.provider AS provider, ${WINDOWS} FROM media_jobs j
      WHERE j.status = 'done' GROUP BY j.provider ORDER BY total_usd DESC`,
    ...windows,
  ).map(tidy);
  const by_project = many<MediaProjectSpend>(
    `SELECT j.project_id AS project_id, p.name AS project_name, ${WINDOWS}
       FROM media_jobs j JOIN projects p ON p.id = j.project_id
      WHERE j.status = 'done' GROUP BY j.project_id ORDER BY total_usd DESC`,
    ...windows,
  ).map(tidy);
  const by_day = many<{ day: string; cost_usd: number }>(
    `SELECT date(created_at, 'localtime') AS day, COALESCE(SUM(cost_usd), 0) AS cost_usd
       FROM media_jobs WHERE status = 'done' AND created_at >= ?
      GROUP BY day ORDER BY day DESC`,
    month,
  ).map(r => ({ day: r.day, cost_usd: round(r.cost_usd) }));

  return { totals: tidy(totals), by_provider, by_project, by_day };
}
