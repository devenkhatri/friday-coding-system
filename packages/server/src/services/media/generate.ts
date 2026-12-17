import fs from 'node:fs';
import path from 'node:path';
import type {
  ClipRequest,
  MediaCallFields,
  MediaPending,
  MediaResult,
  MusicRequest,
  StillRequest,
  VoiceRequest,
} from '@friday/shared';
import { parseJson } from '../../db.js';
import type { RunRow } from '../../db/rows.js';
import type { WorkflowDef } from '../../workflow-schema.js';
import { checkBudget } from './budget.js';
import { findCached, paramHash, serveCached } from './cache.js';
import { startJob, waitForJob } from './jobs.js';
import { hashFile, insideRun } from './paths.js';
import { estimate } from './registry.js';
import { projectVideoSettings, resolveProvider, type ResolvedProvider } from './settings.js';
import { answer, getJob, type NewJob } from './store.js';
import { MediaError, type MediaCall } from './types.js';

// One media call from a stage, end to end: where the file goes, which provider
// and model, the cache, the budget, then the job (docs/video-plan.md,
// Sub-project 4). The route hands over the run its token named and the parsed
// body; nothing here trusts a path it has not checked.

export type MediaAsk =
  | { kind: 'clip'; req: ClipRequest }
  | { kind: 'still'; req: StillRequest }
  | { kind: 'voice'; req: VoiceRequest }
  | { kind: 'music'; req: MusicRequest };

// How long a request waits for its job before answering "still running".
export const WAIT = { ms: 20_000 };

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function outPath(run: RunRow, out: string): string {
  const abs = insideRun(run, out, 'out');
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    throw new MediaError('bad_request', `out names a folder (${out}); give it a file name.`);
  }
  return abs;
}

function referenceImage(run: RunRow, image: string): string {
  const abs = insideRun(run, image, 'image');
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new MediaError('bad_request', `The reference image ${image} does not exist.`);
  }
  if (!IMAGE_EXT.has(path.extname(abs).toLowerCase())) {
    throw new MediaError('bad_request', 'A reference image must be a PNG, JPEG or WebP file.');
  }
  return abs;
}

// The request as the driver gets it: every optional field settled, and the
// model name left to the row rather than repeated in the parameters.
function normalize(ask: MediaAsk, resolved: ResolvedProvider, image: string | null): MediaCall {
  switch (ask.kind) {
    case 'clip':
      return {
        kind: 'clip',
        req: {
          prompt: ask.req.prompt,
          seconds: ask.req.seconds,
          aspect: ask.req.aspect,
          resolution: resolved.model.resolution,
          image,
        },
      };
    case 'still':
      return { kind: 'still', req: { prompt: ask.req.prompt, aspect: ask.req.aspect } };
    case 'voice':
      return { kind: 'voice', req: { text: ask.req.text, voice: resolved.voice } };
    case 'music':
      return {
        kind: 'music',
        req: { prompt: ask.req.prompt, seconds: ask.req.seconds, sound_effect: ask.req.sound_effect ?? false },
      };
  }
}

// The stage the run is in, when the shim did not say.
function currentStage(run: RunRow): string | null {
  const wf = parseJson<WorkflowDef | null>(run.workflow_def, null);
  return wf?.stages?.[run.stage_index]?.id ?? null;
}

export async function generate(
  run: RunRow,
  ask: MediaAsk,
  fields: MediaCallFields,
): Promise<MediaResult | MediaPending> {
  const out = outPath(run, fields.out);
  const image = ask.kind === 'clip' && ask.req.image ? referenceImage(run, ask.req.image) : null;
  const settings = projectVideoSettings(run.project_id);
  const resolved = resolveProvider(settings, ask.kind, {
    provider: fields.provider,
    model: ask.req.model,
    resolution: ask.kind === 'clip' ? ask.req.resolution : null,
    soundEffect: ask.kind === 'music' ? (ask.req.sound_effect ?? false) : false,
    voice: ask.kind === 'voice' ? ask.req.voice : null,
  });
  const call = normalize(ask, resolved, image);
  const hash = paramHash(resolved.model, call, image ? await hashFile(image) : null);
  const job: NewJob = {
    run,
    stageId: fields.stage_id ?? currentStage(run),
    scene: fields.scene ?? null,
    call,
    model: resolved.model,
    hash,
    out,
    estimate: estimate(resolved.model, call),
  };

  const hit = findCached(run.project_id, resolved.model, hash);
  if (hit) return answer(await serveCached(hit, job));

  checkBudget(run.id, job.estimate, settings.budget_usd);
  const id = startJob(job);
  return answer((await waitForJob(id, WAIT.ms))!);
}

// GET /api/media/jobs/:jobId: the same answer for a job that was still running
// when its POST returned, waiting a little for it first. Only the run that
// asked may follow its jobs.
export async function jobAnswer(run: RunRow, jobId: number): Promise<MediaResult | MediaPending> {
  const row = getJob(jobId);
  if (!row || row.run_id !== run.id) throw new MediaError('bad_request', `This run has no media job ${jobId}.`);
  return answer((await waitForJob(jobId, WAIT.ms))!);
}
