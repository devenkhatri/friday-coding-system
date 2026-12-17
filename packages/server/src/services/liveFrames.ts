import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../env.js';

// The live view of a flow: while a stage that has the product running drives
// it, the flow helper writes a frame every second (two on a device) into the
// run's live directory, with a JSON note naming the flow and the step. The
// run's page polls it. Nothing is kept: the directory is cleared when the
// stage starts and removed when it ends, and a note older than a few seconds
// is treated as over.

export const LIVE_DIR = path.join(DATA_DIR, 'live');
const STALE_MS = 8_000;

export interface LiveFrame {
  flow: string;
  step: string;
  at: string;
  ext: 'jpg' | 'png';
}

export const dirFor = (runId: number) => path.join(LIVE_DIR, `run-${runId}`);

// A fresh, empty live directory for a run, handed to the stage as FRIDAY_LIVE_DIR.
export function prepare(runId: number): string {
  const dir = dirFor(runId);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function clear(runId: number): void {
  try {
    fs.rmSync(dirFor(runId), { recursive: true, force: true });
  } catch {
    /* already gone */
  }
}

// The current frame's note, or null when no flow is running for this run.
export function read(runId: number): LiveFrame | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dirFor(runId), 'latest.json'), 'utf8'));
    const raw = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    const at = Date.parse(typeof raw.at === 'string' ? raw.at : '');
    if (!Number.isFinite(at) || Date.now() - at > STALE_MS) return null;
    const ext: 'jpg' | 'png' = raw.ext === 'png' ? 'png' : 'jpg';
    if (!fs.existsSync(path.join(dirFor(runId), `latest.${ext}`))) return null;
    return {
      flow: typeof raw.flow === 'string' ? raw.flow : '',
      step: typeof raw.step === 'string' ? raw.step : '',
      at: new Date(at).toISOString(),
      ext,
    };
  } catch {
    return null;
  }
}

export function framePath(runId: number): { path: string; type: string } | null {
  const frame = read(runId);
  if (!frame) return null;
  return {
    path: path.join(dirFor(runId), `latest.${frame.ext}`),
    type: frame.ext === 'png' ? 'image/png' : 'image/jpeg',
  };
}
