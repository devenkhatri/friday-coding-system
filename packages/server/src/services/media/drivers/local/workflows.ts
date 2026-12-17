import type { MediaAspect } from '@friday/shared';
import wanTemplate from './workflows/wan22-ti2v-5b.json';
import fluxTemplate from './workflows/flux2-klein-4b.json';

// ComfyUI API-format workflows for the two local ComfyUI models, and the
// injection of a request's parameters into them. The JSON files are the
// official templates ("Wan2.2 5B video generation", "Flux.2 Klein 4B") as node
// graphs in API format (docs.comfy.org/tutorials/video/wan/wan2_2 and
// docs.comfy.org/tutorials/flux/flux-2-klein, seen 2026-09-30); this module
// only sets the prompt, seed, size, length and fps, by node id.

export interface ComfyNode {
  class_type: string;
  inputs: Record<string, unknown>;
}
export type ComfyWorkflow = Record<string, ComfyNode>;

// Wan 2.2 5B works in 32 pixel steps at 24 fps; length is 4n+1 frames.
export const WAN_FPS = 24;
export const WAN_MAX_SECONDS = 10;
const WAN_SIZE: Record<MediaAspect, [number, number]> = {
  '16:9': [1280, 704],
  '9:16': [704, 1280],
  '1:1': [960, 960],
};
const FLUX_SIZE: Record<MediaAspect, [number, number]> = {
  '16:9': [1536, 864],
  '9:16': [864, 1536],
  '1:1': [1024, 1024],
};

// The graph is cloned per call so a template is never mutated.
function clone(template: unknown): ComfyWorkflow {
  return JSON.parse(JSON.stringify(template)) as ComfyWorkflow;
}

function node(wf: ComfyWorkflow, id: string): ComfyNode {
  const n = wf[id];
  if (!n) throw new Error(`workflow template has no node ${id}`);
  return n;
}

export function wanFrames(seconds: number): number {
  const s = Math.min(WAN_MAX_SECONDS, Math.max(1, seconds));
  return Math.round((s * WAN_FPS) / 4) * 4 + 1;
}

export function wanSeconds(frames: number): number {
  return Math.round(((frames - 1) / WAN_FPS) * 10) / 10;
}

// `image` is the name ComfyUI gave an uploaded reference image, if any: Wan's
// 5B model is text-and-image-to-video, and the image becomes the start frame.
export function buildWanWorkflow(p: {
  prompt: string;
  seconds: number;
  aspect: MediaAspect;
  seed: number;
  image: string | null;
}): ComfyWorkflow {
  const wf = clone(wanTemplate);
  const [width, height] = WAN_SIZE[p.aspect];
  node(wf, '6').inputs.text = p.prompt;
  node(wf, '3').inputs.seed = p.seed;
  const latent = node(wf, '55').inputs;
  latent.width = width;
  latent.height = height;
  latent.length = wanFrames(p.seconds);
  node(wf, '57').inputs.fps = WAN_FPS;
  if (p.image) {
    wf['56'] = { class_type: 'LoadImage', inputs: { image: p.image } };
    latent.start_image = ['56', 0];
  }
  return wf;
}

export function buildFluxWorkflow(p: { prompt: string; aspect: MediaAspect; seed: number }): ComfyWorkflow {
  const wf = clone(fluxTemplate);
  const [width, height] = FLUX_SIZE[p.aspect];
  node(wf, '4').inputs.text = p.prompt;
  node(wf, '9').inputs.noise_seed = p.seed;
  for (const id of ['6', '7']) {
    node(wf, id).inputs.width = width;
    node(wf, id).inputs.height = height;
  }
  return wf;
}

// The model files each workflow loads, read from the templates so the Settings
// test and the error messages never drift from what is actually sent.
export interface RequiredFile {
  input: 'unet_name' | 'clip_name' | 'vae_name';
  loader: 'UNETLoader' | 'CLIPLoader' | 'VAELoader';
  file: string;
}

function required(template: unknown): RequiredFile[] {
  const out: RequiredFile[] = [];
  for (const n of Object.values(clone(template))) {
    for (const input of ['unet_name', 'clip_name', 'vae_name'] as const) {
      const v = n.inputs[input];
      if (typeof v === 'string') out.push({ input, loader: n.class_type as RequiredFile['loader'], file: v });
    }
  }
  return out;
}

export const WAN_FILES = required(wanTemplate);
export const FLUX_FILES = required(fluxTemplate);
export const WAN_NODES = ['Wan22ImageToVideoLatent', 'CreateVideo', 'SaveVideo'];
export const FLUX_NODES = ['EmptyFlux2LatentImage', 'Flux2Scheduler'];

// Where ComfyUI expects each kind of file, for the "download it into" message.
export const MODEL_FOLDER: Record<RequiredFile['input'], string> = {
  unet_name: 'models/diffusion_models',
  clip_name: 'models/text_encoders',
  vae_name: 'models/vae',
};
