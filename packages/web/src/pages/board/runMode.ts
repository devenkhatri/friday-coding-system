import type { ProjectDetail } from '../../api';

// The board toolbar's run control as data (docs/autopilot-plan.md, Chunk B).

export type RunMode = 'paused' | 'auto' | 'autopilot';

export function runModeOf(project: ProjectDetail['project']): RunMode {
  if (!project.auto_run) return 'paused';
  return project.autopilot ? 'autopilot' : 'auto';
}

// The body a press sends: every position writes both flags, so a stale one can
// never linger (Autopilot on also turns auto_run on server-side).
export function runModePatch(mode: RunMode): { auto_run: boolean; autopilot: boolean } {
  return { auto_run: mode !== 'paused', autopilot: mode === 'autopilot' };
}

// The reason Autopilot paused itself, or null. The board toolbar shows it as
// a line of its own; the button's tooltip alone is unreadable on a touch screen.
export function autopilotPausedReason(project: ProjectDetail['project']): string | null {
  return runModeOf(project) === 'autopilot' ? (project.autopilot_paused_reason ?? null) : null;
}
