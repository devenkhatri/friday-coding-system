import { describe, it, expect } from 'vitest';
import { buildConsoleItems } from './consoleItems';
import type { BoardData, BoardRun, StageState } from '../../api';

// Pure grouping logic pulled out of Board.tsx (already past its own 400-line
// budget): which activeRuns become a LeadCard, which stay a lone RunStrip,
// and in what order.

function makeStage(over: Partial<StageState> = {}): StageState {
  return {
    id: 'implement',
    title: 'Implement',
    status: 'running',
    summary: '',
    session_id: null,
    attempts: 1,
    model: 'opus',
    ...over,
  };
}

function makeRun(over: Partial<BoardRun> = {}): BoardRun {
  return {
    id: 1,
    task_id: 1,
    workflow_name: 'Feature',
    status: 'running',
    stages: [makeStage()],
    stage_index: 0,
    cost_usd: 0,
    started_at: '2026-09-01T00:00:00.000Z',
    last_line: '',
    repo_id: 1,
    repo_name: 'repo',
    scope: 'repo',
    parked: false,
    ...over,
  };
}

function board(over: Partial<Pick<BoardData, 'activeRuns' | 'leads'>>): Pick<BoardData, 'activeRuns' | 'leads'> {
  return { activeRuns: [], leads: [], ...over };
}

describe('buildConsoleItems', () => {
  it('groups a lead run and its children into one lead item', () => {
    const lead = makeRun({ id: 100, task_id: 1, scope: 'project', repo_id: null, repo_name: null, parked: true });
    const child = makeRun({ id: 101, task_id: 1, scope: 'repo' });
    const items = buildConsoleItems(
      board({ activeRuns: [lead, child], leads: [{ run_id: 100, task_id: 1, repos: [] }] }),
    );

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'lead', run: { id: 100 }, children: [{ id: 101 }] });
  });

  it('leaves a project-scope run with no leads entry as a lone strip', () => {
    const run = makeRun({ id: 200, task_id: 2, scope: 'project', repo_id: null, repo_name: null });
    const items = buildConsoleItems(board({ activeRuns: [run], leads: [] }));

    expect(items).toEqual([expect.objectContaining({ kind: 'strip', run: expect.objectContaining({ id: 200 }) })]);
  });

  it('renders a plain single-repo run as a lone strip', () => {
    const run = makeRun({ id: 300, task_id: 3 });
    const items = buildConsoleItems(board({ activeRuns: [run], leads: [] }));

    expect(items).toEqual([expect.objectContaining({ kind: 'strip', run: expect.objectContaining({ id: 300 }) })]);
  });

  it('floats a waiting lead (or one with a waiting child) above everything else', () => {
    const okLead = makeRun({ id: 1, task_id: 1, scope: 'project', started_at: '2026-09-01T00:00:00.000Z' });
    const waitingChild = makeRun({ id: 2, task_id: 2, scope: 'repo', status: 'waiting' });
    const waitingLead = makeRun({ id: 3, task_id: 2, scope: 'project', started_at: '2026-09-02T00:00:00.000Z' });
    const items = buildConsoleItems(
      board({
        activeRuns: [okLead, waitingChild, waitingLead],
        leads: [
          { run_id: 1, task_id: 1, repos: [] },
          { run_id: 3, task_id: 2, repos: [] },
        ],
      }),
    );

    expect(items[0]).toMatchObject({ kind: 'lead', run: { id: 3 } });
  });
});
