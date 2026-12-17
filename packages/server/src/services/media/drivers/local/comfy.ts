import fs from 'node:fs';
import path from 'node:path';
import { asRecord, str, truncate } from '../../../../util.js';
import { MediaError, VendorForgotError } from '../../types.js';
import { baseUrl, request } from './http.js';
import { MODEL_FOLDER, type ComfyWorkflow, type RequiredFile } from './workflows.js';

// A small ComfyUI client: the endpoints of the server API in
// https://docs.comfy.org/development/comfyui-server/comms_routes (seen
// 2026-09-30). POST /prompt queues an API-format workflow and answers
// { prompt_id, number }; GET /history/{prompt_id} has an entry once the run is
// over; GET /view serves an output file; GET /queue lists what is running or
// waiting; POST /upload/image takes a reference image.

const WHAT = 'ComfyUI';
const OOM = /out of memory|OutOfMemoryError|Allocation on device/i;

export function comfyBase(raw: string | null): string {
  return baseUrl(raw, WHAT);
}

// A missing model file, named: ComfyUI rejects a workflow whose loader names a
// file it does not have with a value_not_in_list error on that input.
function missingFile(nodeErrors: Record<string, unknown>): string | null {
  for (const entry of Object.values(nodeErrors)) {
    const errors = asRecord(entry).errors;
    if (!Array.isArray(errors)) continue;
    for (const e of errors) {
      const rec = asRecord(e);
      const info = asRecord(rec.extra_info);
      const input = str(info.input_name) as RequiredFile['input'];
      const file = str(info.received_value);
      if (str(rec.type) === 'value_not_in_list' && MODEL_FOLDER[input] && file) {
        return `ComfyUI does not have the model file ${file}: download it into ${MODEL_FOLDER[input]} in the ComfyUI folder and try again.`;
      }
    }
  }
  return null;
}

// What a rejected POST /prompt body says, as a MediaError.
export function promptRejection(status: number, body: unknown): MediaError {
  const rec = asRecord(body);
  const missing = missingFile(asRecord(rec.node_errors));
  if (missing) return new MediaError('vendor_refused', missing);
  const err = asRecord(rec.error);
  const text = str(err.message) || (typeof rec.error === 'string' ? rec.error : '') || `HTTP ${status}`;
  const details = str(err.details);
  if (str(err.type) === 'missing_node_type') {
    return new MediaError(
      'vendor_refused',
      `ComfyUI is missing a node this workflow needs (${truncate(details || text, 200)}): update ComfyUI.`,
    );
  }
  return new MediaError(
    'vendor_refused',
    `ComfyUI rejected the workflow: ${truncate(`${text} ${details}`.trim(), 300)}`,
  );
}

// A run that failed: the history entry's execution_error message.
export function executionFailure(entry: Record<string, unknown>): MediaError {
  const messages = asRecord(entry.status).messages;
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (!Array.isArray(m) || m[0] !== 'execution_error') continue;
      const d = asRecord(m[1]);
      const text = `${str(d.exception_type)} ${str(d.exception_message)}`;
      if (OOM.test(text)) {
        return new MediaError(
          'vendor_refused',
          'ComfyUI ran out of GPU memory: try a shorter clip, close other programs using the GPU, or choose a smaller model.',
        );
      }
      const why = str(d.exception_message).trim() || 'no message';
      return new MediaError(
        'vendor_refused',
        `ComfyUI failed in ${str(d.node_type) || 'a node'}: ${truncate(why, 300)}`,
      );
    }
  }
  return new MediaError('vendor_refused', 'ComfyUI failed to make this and gave no reason.');
}

async function json(res: Response): Promise<unknown> {
  try {
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

export async function queuePrompt(base: string, workflow: ComfyWorkflow, clientId: string): Promise<string> {
  const res = await request(WHAT, `${base}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: workflow, client_id: clientId }),
  });
  const body = await json(res);
  if (!res.ok) throw promptRejection(res.status, body);
  const id = str(asRecord(body).prompt_id);
  if (!id) throw new MediaError('vendor_refused', 'ComfyUI accepted the workflow but gave no prompt id.');
  return id;
}

export async function uploadImage(base: string, file: string): Promise<string> {
  const form = new FormData();
  form.append('image', new Blob([new Uint8Array(fs.readFileSync(file))]), path.basename(file));
  form.append('overwrite', 'true');
  const res = await request(WHAT, `${base}/upload/image`, { method: 'POST', body: form });
  const body = asRecord(await json(res));
  if (!res.ok || !str(body.name)) {
    throw new MediaError('bad_request', `ComfyUI would not take the reference image ${path.basename(file)}.`);
  }
  const sub = str(body.subfolder);
  return sub ? `${sub}/${str(body.name)}` : str(body.name);
}

export interface OutputFile {
  filename: string;
  subfolder: string;
  type: string;
}

// The first saved file in a finished run's outputs. SaveVideo and SaveImage
// both list theirs under `images`; older nodes use `gifs` or `videos`.
export function firstOutput(entry: Record<string, unknown>): OutputFile | null {
  for (const node of Object.values(asRecord(entry.outputs))) {
    const rec = asRecord(node);
    for (const key of ['images', 'videos', 'gifs']) {
      const list = rec[key];
      if (!Array.isArray(list)) continue;
      for (const f of list) {
        const o = asRecord(f);
        if (str(o.filename) && str(o.type) !== 'temp') {
          return { filename: str(o.filename), subfolder: str(o.subfolder), type: str(o.type) || 'output' };
        }
      }
    }
  }
  return null;
}

// null while the run is queued or going; the history entry once it is over.
// An id ComfyUI has neither in history nor in its queue is one it forgot (a
// restart clears both).
export async function history(base: string, promptId: string): Promise<Record<string, unknown> | null> {
  const res = await request(WHAT, `${base}/history/${encodeURIComponent(promptId)}`);
  const body = asRecord(await json(res));
  const entry = asRecord(body[promptId]);
  if (Object.keys(entry).length) {
    const status = asRecord(entry.status);
    const done = status.completed === true || str(status.status_str) === 'error' || !!firstOutput(entry);
    return done ? entry : null;
  }
  const queue = asRecord(await json(await request(WHAT, `${base}/queue`)));
  const running = Array.isArray(queue.queue_running) ? (queue.queue_running as unknown[]) : [];
  const pending = Array.isArray(queue.queue_pending) ? (queue.queue_pending as unknown[]) : [];
  if ([...running, ...pending].some(item => Array.isArray(item) && item[1] === promptId)) return null;
  throw new VendorForgotError(`ComfyUI has no prompt ${promptId}`);
}

export async function download(base: string, file: OutputFile, dest: string): Promise<void> {
  const qs = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder, type: file.type });
  const res = await request(WHAT, `${base}/view?${qs.toString()}`, {}, 120_000);
  if (!res.ok) throw new MediaError('vendor_refused', `ComfyUI would not serve ${file.filename} (HTTP ${res.status}).`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

// GET /object_info/{class}: the node's input lists, or null when the server
// does not know the node (it answers an empty object).
export async function nodeInfo(base: string, cls: string): Promise<Record<string, unknown> | null> {
  const res = await request(WHAT, `${base}/object_info/${cls}`);
  if (!res.ok) return null;
  const info = asRecord(asRecord(await json(res))[cls]);
  return Object.keys(info).length ? info : null;
}

// The values a loader node's input accepts: the model files ComfyUI has.
export function inputChoices(info: Record<string, unknown>, input: string): string[] {
  const spec = asRecord(asRecord(info.input).required)[input];
  const first: unknown = Array.isArray(spec) ? (spec as unknown[])[0] : null;
  return Array.isArray(first) ? (first as unknown[]).filter((v): v is string => typeof v === 'string') : [];
}
