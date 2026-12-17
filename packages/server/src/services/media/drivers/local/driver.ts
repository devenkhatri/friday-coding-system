import crypto from 'node:crypto';
import path from 'node:path';
import type { MediaModel } from '@friday/shared';
import { getSetting } from '../../../../db.js';
import { errorMessage } from '../../../../util.js';
import {
  MediaError,
  type DriverJob,
  type DriverOutcome,
  type DriverTestResult,
  type MediaDriver,
} from '../../types.js';
import {
  comfyBase,
  download,
  executionFailure,
  firstOutput,
  history,
  inputChoices,
  nodeInfo,
  queuePrompt,
  uploadImage,
} from './comfy.js';
import { speak, speechBase, testSpeech } from './speech.js';
import {
  buildFluxWorkflow,
  buildWanWorkflow,
  FLUX_FILES,
  FLUX_NODES,
  MODEL_FOLDER,
  WAN_FILES,
  WAN_NODES,
  wanFrames,
  wanSeconds,
  type RequiredFile,
} from './workflows.js';

// The Local provider (docs/video-plan.md, Sub-project 4): clips and stills
// through a ComfyUI server on this machine, voice through an OpenAI-compatible
// speech server. Both URLs are instance settings (`comfyui_url`,
// `local_speech_url`). Everything is free, so cost is always 0.

export const WAN_MODEL = 'wan2.2-ti2v-5b';
export const LTX_MODEL = 'ltx-2.3-22b-distilled';
export const FLUX_MODEL = 'flux.2-klein-4b';
export const KOKORO_MODEL = 'kokoro-82m';

const MEDIA_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

// The rows the registry lists for Local, exported by name for the registry to
// take over; free, and not vendor prices, so they are confirmed.
export const LOCAL_MODELS: readonly MediaModel[] = [
  local('clip', WAN_MODEL, 'second', 'Wan 2.2 TI2V 5B (ComfyUI)'),
  local('clip', LTX_MODEL, 'second', 'LTX 2.3 22B distilled (ComfyUI)'),
  local('still', FLUX_MODEL, 'image', 'FLUX.2 [klein] 4B (ComfyUI)'),
  local('voice', KOKORO_MODEL, 'kchar', 'Kokoro 82M (Kokoro-FastAPI)'),
];

function local(
  capability: MediaModel['capability'],
  model: string,
  unit: MediaModel['unit'],
  label: string,
): MediaModel {
  return {
    provider: 'local',
    capability,
    model,
    resolution: null,
    unit,
    price_usd: 0,
    label,
    seen: '2026-09-30',
    confirmed: true,
  };
}

const comfyUrl = (): string | null => getSetting('comfyui_url');
const speechUrl = (): string | null => getSetting('local_speech_url');

function seed(): number {
  return crypto.randomInt(0, 2 ** 31);
}

async function start(job: DriverJob): Promise<DriverOutcome> {
  const call = job.call;
  if (call.kind === 'music') throw new MediaError('no_provider', 'Local has no music model.');
  if (call.kind === 'voice') return speak(speechBase(speechUrl()), job, call.req.text, call.req.voice);
  const base = comfyBase(comfyUrl());
  const clientId = `friday-media-${job.jobId}`;
  if (call.kind === 'still') {
    const wf = buildFluxWorkflow({ prompt: call.req.prompt, aspect: call.req.aspect, seed: seed() });
    return { status: 'running', vendorJobId: await queuePrompt(base, wf, clientId) };
  }
  if (job.model !== WAN_MODEL) {
    throw new MediaError('bad_request', `The local clip model ${job.model} has no workflow yet; use ${WAN_MODEL}.`);
  }
  const image = call.req.image ? await uploadImage(base, call.req.image) : null;
  const wf = buildWanWorkflow({
    prompt: call.req.prompt,
    seconds: call.req.seconds,
    aspect: call.req.aspect,
    seed: seed(),
    image,
  });
  return { status: 'running', vendorJobId: await queuePrompt(base, wf, clientId) };
}

async function poll(job: DriverJob, vendorJobId: string): Promise<DriverOutcome | null> {
  const base = comfyBase(comfyUrl());
  const entry = await history(base, vendorJobId);
  if (!entry) return null;
  const out = firstOutput(entry);
  if (!out) throw executionFailure(entry);
  const ext = path.extname(out.filename).toLowerCase();
  const file = path.join(job.dir, `local-${job.call.kind}${ext}`);
  await download(base, out, file);
  const seconds = job.call.kind === 'clip' ? wanSeconds(wanFrames(job.call.req.seconds)) : null;
  return { status: 'done', file, mediaType: MEDIA_TYPES[ext] ?? 'application/octet-stream', seconds, costUsd: 0 };
}

// Which of a workflow's model files ComfyUI lacks, and which nodes.
async function missingFor(base: string, files: RequiredFile[], nodes: string[]): Promise<string[]> {
  const missing: string[] = [];
  const choices = new Map<string, string[]>();
  for (const f of files) {
    if (!choices.has(f.loader)) {
      const info = await nodeInfo(base, f.loader);
      choices.set(f.loader, info ? inputChoices(info, f.input) : []);
    }
    if (!choices.get(f.loader)?.includes(f.file)) missing.push(`${f.file} (into ${MODEL_FOLDER[f.input]})`);
  }
  for (const n of nodes) if (!(await nodeInfo(base, n))) missing.push(`the ${n} node (update ComfyUI)`);
  return missing;
}

async function test(): Promise<DriverTestResult> {
  const parts: string[] = [];
  let ok = true;
  const comfy = comfyUrl()?.trim();
  const speech = speechUrl()?.trim();
  if (!comfy && !speech) return { ok: false, message: 'Set the ComfyUI URL or the speech server URL first.' };
  if (comfy) {
    try {
      const base = comfyBase(comfy);
      const clip = await missingFor(base, WAN_FILES, WAN_NODES);
      const still = await missingFor(base, FLUX_FILES, FLUX_NODES);
      const line = (what: string, m: string[]): string =>
        m.length ? `${what} is missing ${m.join(', ')}` : `${what} is ready`;
      if (clip.length || still.length) ok = false;
      parts.push(
        `ComfyUI answers at ${base}: ${line('clips (Wan 2.2 5B)', clip)}; ${line('stills (FLUX.2 klein 4B)', still)}.`,
      );
    } catch (err) {
      ok = false;
      parts.push(errorMessage(err));
    }
  }
  if (speech) {
    try {
      parts.push(await testSpeech(speech));
    } catch (err) {
      ok = false;
      parts.push(errorMessage(err));
    }
  }
  return { ok, message: parts.join(' ') };
}

export const localDriver: MediaDriver = {
  id: 'local',
  capabilities: ['clip', 'still', 'voice'],
  connected: () => !!(comfyUrl()?.trim() || speechUrl()?.trim()),
  start,
  poll,
  test,
};
