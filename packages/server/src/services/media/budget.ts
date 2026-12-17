import { one } from '../../db.js';
import { MediaError } from './types.js';

// The media budget (docs/video-plan.md, Sub-project 4, "The seam"): the
// project sets how much one run may spend on media (ProjectVideoSettings'
// budget_usd, ten dollars by default), and each call is checked against what
// this run has already committed before any vendor is asked.
//
// Committed means finished jobs at what they cost plus jobs still with a
// vendor at what they were estimated at, so two calls made at once cannot both
// slip under the line. A cache hit costs nothing and a failure is not charged.

export function runSpend(runId: number): number {
  const row = one<{ spent: number | null }>(
    `SELECT SUM(CASE WHEN status = 'done' THEN cost_usd
                     WHEN status IN ('pending', 'running') THEN estimate_usd
                     ELSE 0 END) AS spent
       FROM media_jobs WHERE run_id = ?`,
    runId,
  );
  return Math.round((row?.spent ?? 0) * 10_000) / 10_000;
}

function dollars(n: number): string {
  return `$${n.toFixed(n < 1 && n > 0 ? 4 : 2)}`;
}

// Refuses a call when what the run has committed plus this call's estimate
// would go over the budget.
export function checkBudget(runId: number, estimateUsd: number, budgetUsd: number): void {
  const spent = runSpend(runId);
  if (spent + estimateUsd > budgetUsd + 1e-9) {
    throw new MediaError(
      'over_budget',
      `This would cost about ${dollars(estimateUsd)}; this run has already spent ${dollars(spent)} of its ` +
        `${dollars(budgetUsd)} media budget. Ask whether to raise the budget in Project settings, Video, ` +
        `or choose a cheaper model or a shorter length.`,
    );
  }
}
