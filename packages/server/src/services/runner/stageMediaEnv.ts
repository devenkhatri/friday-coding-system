import { parseJson } from '../../db.js';
import { PORT } from '../../env.js';
import { targetOf } from '../workflowTarget.js';
import * as toolShims from '../toolShims.js';
import type { RunRow } from './state.js';

// What a video stage needs to call friday-media (docs/video-plan.md,
// Sub-project 4, "The shim and the run token"): where this server answers, the
// run's token, and the shim directory on PATH. Nothing else - a provider's key
// never reaches a stage. Empty for a code run, which has no business spending
// on media, and for a run with no token yet.

export function mediaApiUrl(): string {
  return `http://127.0.0.1:${PORT}`;
}

export function stageMediaEnv(run: Pick<RunRow, 'token' | 'workflow_def'>, stageId: string): Record<string, string> {
  if (!run.token || targetOf(parseJson<{ target?: unknown } | null>(run.workflow_def, null)) !== 'video') return {};
  const shims = toolShims.pathWithShims();
  return {
    FRIDAY_API_URL: mediaApiUrl(),
    FRIDAY_RUN_TOKEN: run.token,
    FRIDAY_STAGE_ID: stageId,
    [shims.key]: shims.value,
  };
}
