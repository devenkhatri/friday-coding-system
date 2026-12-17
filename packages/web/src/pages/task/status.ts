// The status vocabulary used on the header, the Details sheet and the
// activity log. Kept in its own plain module so this file exports only
// constants, never a component - the mix is what trips up React Fast Refresh.

export const STATUS_LABELS: Record<string, string> = {
  backlog: 'Backlog',
  ready: 'Ready',
  running: 'Running',
  waiting: 'Waiting on You',
  review: 'In Review',
  done: 'Done',
};

export const STATUS_COLOR: Record<string, string | undefined> = {
  waiting: 'var(--yellow)',
  running: 'var(--accent)',
  done: 'var(--green)',
  review: 'var(--green)',
};
