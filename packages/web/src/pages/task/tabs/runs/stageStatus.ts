import type { StageState } from '../../../../api';

// A run that was stopped or failed can leave a stage stored as running - the
// runner never came back to close it. Read against its run, that stage did not
// finish, so it says "stopped" rather than "working now" on a run that is
// plainly over.
export function shownStatus(stage: StageState, runStatus: string): string {
  const runOver = !['running', 'waiting'].includes(runStatus);
  if (runOver && (stage.status === 'running' || stage.status === 'waiting')) return 'canceled';
  return stage.status;
}
