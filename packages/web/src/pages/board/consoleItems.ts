import { type BoardData, type BoardLead, type BoardRun } from '../../api';

// Grouping the run console's activeRuns into what actually gets a card: one
// LeadCard per product task with a lead run (docs/product-tasks-plan.md), one
// RunStrip for everything else. Split out of Board.tsx (already past its own
// 400-line budget) rather than grown inline there.
//
// A lead is a project-scope run named in BoardData.leads; its children are the
// task's repo-scope runs. Anything else - a plain single-repo run, or a
// project-scope run that for some reason has no leads entry yet - is a lone
// strip exactly as the console has always shown it.

export interface ConsoleLeadItem {
  kind: 'lead';
  lead: BoardLead;
  run: BoardRun;
  children: BoardRun[];
  startedAt: string;
  waiting: boolean;
}

export interface ConsoleStripItem {
  kind: 'strip';
  run: BoardRun;
  startedAt: string;
  waiting: boolean;
}

export type ConsoleItem = ConsoleLeadItem | ConsoleStripItem;

export function buildConsoleItems(data: Pick<BoardData, 'activeRuns' | 'leads'>): ConsoleItem[] {
  const leadByRunId = new Map(data.leads.map(l => [l.run_id, l]));
  const leadByTask = new Map(data.leads.map(l => [l.task_id, l]));

  const childrenByTask = new Map<number, BoardRun[]>();
  for (const run of data.activeRuns) {
    if (run.scope === 'repo' && leadByTask.has(run.task_id)) {
      const list = childrenByTask.get(run.task_id) ?? [];
      list.push(run);
      childrenByTask.set(run.task_id, list);
    }
  }

  const items: ConsoleItem[] = [];
  for (const run of data.activeRuns) {
    const lead = run.scope === 'project' ? leadByRunId.get(run.id) : undefined;
    if (lead) {
      const children = childrenByTask.get(run.task_id) ?? [];
      items.push({
        kind: 'lead',
        lead,
        run,
        children,
        startedAt: run.started_at,
        waiting: run.status === 'waiting' || children.some(c => c.status === 'waiting'),
      });
    } else if (!(run.scope === 'repo' && leadByTask.has(run.task_id))) {
      items.push({ kind: 'strip', run, startedAt: run.started_at, waiting: run.status === 'waiting' });
    }
  }

  // Blocked items float up, exactly as the plain strip list has always sorted;
  // otherwise oldest first.
  return items.sort((a, b) => {
    if (a.waiting !== b.waiting) return a.waiting ? -1 : 1;
    return a.startedAt < b.startedAt ? -1 : 1;
  });
}
