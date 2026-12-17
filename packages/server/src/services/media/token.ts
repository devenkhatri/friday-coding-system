import crypto from 'node:crypto';
import { one, parseJson, update } from '../../db.js';
import type { RunRow } from '../../db/rows.js';
import { targetOf } from '../workflowTarget.js';
import { MediaError } from './types.js';

// The run token (docs/video-plan.md, Sub-project 4, "The shim and the run
// token"): the only credential a stage's friday-media shim holds. Issued when a
// run starts driving and nulled when it ends, both from runner/lifecycle.ts. It
// is on the row, so a stage reattached after a restart keeps the one its
// process was started with. A provider's key never leaves the server; this
// token only lets the shim ask the server to spend on the run's behalf.

const ENDED = new Set(['done', 'failed', 'canceled']);

// The run's token, minted if it has none. Idempotent: every way into a run's
// loop calls it, and only the first one mints.
export function issueRunToken(runId: number): string | null {
  const run = one<Pick<RunRow, 'token'>>('SELECT token FROM runs WHERE id = ?', runId);
  if (!run) return null;
  if (run.token) return run.token;
  const token = crypto.randomBytes(32).toString('base64url');
  update('runs', runId, { token });
  return token;
}

// Nulls the token once the run has ended; a run that is only waiting on a
// person keeps it, since its next stage is started with the same one.
export function revokeIfEnded(runId: number): void {
  const run = one<Pick<RunRow, 'status' | 'token'>>('SELECT status, token FROM runs WHERE id = ?', runId);
  if (run?.token && ENDED.has(run.status)) update('runs', runId, { token: null });
}

const BEARER = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/;

// The run a request's `Authorization: Bearer <token>` speaks for: a video run
// that is still running. Anything else - no header, a token no run carries, a
// run that has ended or is parked, a run that is not a video run - is refused.
export function runForToken(header: string | undefined): RunRow {
  const match = BEARER.exec(header?.trim() ?? '');
  if (!match) {
    throw new MediaError('unauthorized', 'friday-media needs FRIDAY_RUN_TOKEN, which only a video run’s stage has.');
  }
  const run = one<RunRow>('SELECT * FROM runs WHERE token = ?', match[1]);
  if (!run || !crypto.timingSafeEqual(Buffer.from(run.token ?? ''), Buffer.from(match[1]))) {
    throw new MediaError('unauthorized', 'That run token belongs to no run, or to one that has ended.');
  }
  if (run.status !== 'running') throw new MediaError('unauthorized', 'That run is not running right now.');
  if (targetOf(parseJson<{ target?: unknown } | null>(run.workflow_def, null)) !== 'video') {
    throw new MediaError('unauthorized', 'Media generation is only for video runs.');
  }
  return run;
}
