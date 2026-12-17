// Runner words a person never asked for ("running", "waiting") said as what they
// mean for the work (docs/task-page-plan.md, "Plain words"). One copy for every
// place the task page names a stage's state - the Chat tab's step cards, the
// Runs tab's record and the Map tab's nodes - so the three never drift apart.

export const STATE_WORD: Record<string, string> = {
  running: 'working now',
  waiting: 'waiting for you',
  done: 'done',
  failed: 'failed',
  canceled: 'stopped',
  pending: 'not started',
};

export const STATE_COLOR: Record<string, string> = {
  running: 'var(--accent)',
  waiting: 'var(--yellow)',
  done: 'var(--green)',
  failed: 'var(--red)',
  canceled: 'var(--red)',
};

export function stateWord(status: string): string {
  return STATE_WORD[status] ?? status;
}
