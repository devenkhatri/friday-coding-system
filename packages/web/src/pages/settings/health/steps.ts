import type { Check, SetupStepId } from '../../../api';

// Which row a job's panel belongs under. Read from the step rather than from the
// row's current `fix`, because finishing a step changes that fix: installing
// Claude Code turns its row from "install" into "sign in" while the panel that
// installed it is still on screen.
//
// Shared by the Health tab and the first-run setup page, which show the same
// rows through the same CheckRow/StepPanel pair.
export const STEP_ROW: Record<SetupStepId, string> = {
  'install-git': 'git',
  'install-claude': 'claude',
  'install-gh': 'gh',
  'install-browser': 'browser',
  video_render: 'video_render',
  'sign-in-claude': 'claude',
  'sign-in-github': 'gh',
  'update-claude': 'claude',
};

export function summarize(checks: Check[]): string {
  const missing = checks.filter(c => c.required && !c.ok).length;
  if (missing) return `Friday needs ${missing} thing${missing === 1 ? '' : 's'} before it can run tasks.`;
  const optional = checks.filter(c => !c.required && !c.ok).length;
  if (optional) return `Ready to run tasks; ${optional} optional item${optional === 1 ? ' is' : 's are'} not set up.`;
  return 'Everything Friday needs is ready.';
}
