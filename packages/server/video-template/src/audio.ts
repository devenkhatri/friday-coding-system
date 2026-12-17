// The audio fingerprint written into the manifest: a stable hash of every audio
// input as the composition resolves it, so two cuts can be told apart by ear
// without decoding either. scripts/render.mjs imports this through Node's
// built-in TypeScript type stripping, so its relative import keeps the .ts
// extension and it uses no enums or parameter properties.
import { createHash } from 'node:crypto';
import {
  DEFAULT_MUSIC_VOLUME,
  MUSIC_FADE_IN_SECONDS,
  MUSIC_FADE_OUT_SECONDS,
  type Cut,
  type Scene,
} from './storyboard.ts';

/** Hex sha256 of a file's bytes, by the path relative to public/. */
export type FileHasher = (rel: string) => string;

export interface SceneWindow {
  scene: Scene;
  /** First frame of the scene within the cut. */
  start: number;
  frames: number;
}

export interface AudioFingerprint {
  /** Scene id to the scene's audio hash. */
  scenes: Record<string, string>;
  /** The whole mixed track. */
  track: string;
}

const sha = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

// What plays under one scene: its voice line, its clip's own sound when the
// scene unmutes it, and the slice of the music bed that runs under it.
function sceneInputs(w: SceneWindow, cut: Cut, hashFile: FileHasher) {
  const { scene } = w;
  return {
    voice: scene.voice ? hashFile(scene.voice) : null,
    clip:
      scene.kind === 'clip' && scene.file && (scene.volume ?? 0) > 0
        ? { file: hashFile(scene.file), trim: scene.trim ?? 0, volume: scene.volume ?? 0 }
        : null,
    music: cut.music
      ? {
          file: hashFile(cut.music.file),
          volume: cut.music.volume ?? DEFAULT_MUSIC_VOLUME,
          from: w.start,
          to: w.start + w.frames,
        }
      : null,
  };
}

export function audioFingerprint(
  cut: Cut,
  windows: SceneWindow[],
  fps: number,
  hashFile: FileHasher,
): AudioFingerprint {
  const inputs = windows.map(w => ({ id: w.scene.id, ...sceneInputs(w, cut, hashFile) }));
  const scenes: Record<string, string> = {};
  for (const { id, ...rest } of inputs) scenes[id] = sha(rest);
  const total = windows.reduce((sum, w) => sum + w.frames, 0);
  const track = sha({
    fps,
    total,
    fades: [MUSIC_FADE_IN_SECONDS, MUSIC_FADE_OUT_SECONDS],
    inputs,
  });
  return { scenes, track };
}
