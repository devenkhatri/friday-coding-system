// The cut: the machine-readable form of the approved storyboard.
// storyboard.md is the prose a person approves; src/cut.json is what the
// composition renders and what scripts/render.mjs reads to name the stills and
// write the manifest. Keep the two in step. The README states the contract.

export const FORMATS = ['16:9', '9:16', '1:1'] as const;
export type Format = (typeof FORMATS)[number];

// Where a scene's visual comes from.
export const SOURCES = ['kit', 'recording', 'generated', 'composition'] as const;
export type SceneSource = (typeof SOURCES)[number];

// Which component draws a scene (see src/scenes/index.ts).
export const SCENE_KINDS = ['title', 'caption', 'clip', 'picture', 'logo-outro'] as const;
export type SceneKind = (typeof SCENE_KINDS)[number];

export interface Scene {
  /** Stable id, "01" to "NN"; it names the still and pairs scenes across cuts. */
  id: string;
  title: string;
  kind: SceneKind;
  /** Seconds on screen. */
  duration: number;
  source: SceneSource;
  /** The visual, relative to public/ (brand/..., gen/..., rec/...). Absent for composition-only scenes. */
  file?: string;
  /** On-screen text. */
  text?: string;
  /** A smaller second line under the on-screen text. */
  subtext?: string;
  /** The line the voice reads; the audio itself is `voice`. */
  script?: string;
  /** The voice line's audio file, relative to public/. */
  voice?: string;
  /** The music cue, as the storyboard wrote it. */
  music?: string;
  /** Seconds skipped at the start of a clip. */
  trim?: number;
  /** A clip plays muted unless this is set (0 to 1). */
  volume?: number;
}

export interface MusicBed {
  /** Relative to public/. Looped or trimmed to the cut's length. */
  file: string;
  /** 0 to 1, default 0.35. */
  volume?: number;
}

export interface Cut {
  title: string;
  format: Format;
  /** Frames per second, default 30. */
  fps?: number;
  music?: MusicBed;
  scenes: Scene[];
}

export const DEFAULT_FPS = 30;

// The music bed's default volume and fades; Main.tsx plays with them and the
// audio fingerprint (src/audio.ts) hashes them, so the two cannot disagree.
export const DEFAULT_MUSIC_VOLUME = 0.35;
export const MUSIC_FADE_IN_SECONDS = 0.5;
export const MUSIC_FADE_OUT_SECONDS = 1.5;

export const DIMENSIONS: Record<Format, { width: number; height: number }> = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
};

// The one timing rule, repeated in scripts/render.mjs: each scene lasts its
// duration rounded to whole frames, at least one frame.
export function sceneFrames(scene: Scene, fps: number): number {
  return Math.max(1, Math.round(scene.duration * fps));
}

export function totalFrames(cut: Cut): number {
  const fps = cut.fps ?? DEFAULT_FPS;
  return cut.scenes.reduce((sum, s) => sum + sceneFrames(s, fps), 0);
}

// ---- validation: the JSON is untrusted until it has passed through here ----

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

function optString(o: Json, key: string, where: string): string | undefined {
  const v = o[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new Error(`${where}: "${key}" must be a string`);
  return v;
}

function optNumber(o: Json, key: string, where: string, min: number, max: number): number | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new Error(`${where}: "${key}" must be a number from ${min} to ${max}`);
  }
  return v;
}

function oneOf<T extends string>(o: Json, key: string, allowed: readonly T[], where: string): T {
  const v = o[key];
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    throw new Error(`${where}: "${key}" must be one of ${allowed.join(', ')}`);
  }
  return v as T;
}

const NEEDS_FILE: SceneKind[] = ['clip', 'picture'];

function parseScene(raw: unknown, index: number): Scene {
  const where = `scene ${index + 1}`;
  if (!isObject(raw)) throw new Error(`${where}: must be an object`);
  const id = optString(raw, 'id', where);
  const title = optString(raw, 'title', where);
  if (!id) throw new Error(`${where}: "id" is required`);
  if (!title) throw new Error(`${where}: "title" is required`);
  const duration = optNumber(raw, 'duration', where, 0.1, 600);
  if (duration === undefined) throw new Error(`${where}: "duration" is required`);
  const scene: Scene = {
    id,
    title,
    kind: oneOf(raw, 'kind', SCENE_KINDS, where),
    duration,
    source: oneOf(raw, 'source', SOURCES, where),
    file: optString(raw, 'file', where),
    text: optString(raw, 'text', where),
    subtext: optString(raw, 'subtext', where),
    script: optString(raw, 'script', where),
    voice: optString(raw, 'voice', where),
    music: optString(raw, 'music', where),
    trim: optNumber(raw, 'trim', where, 0, 36000),
    volume: optNumber(raw, 'volume', where, 0, 1),
  };
  if (NEEDS_FILE.includes(scene.kind) && !scene.file) throw new Error(`${where}: a ${scene.kind} scene needs "file"`);
  if (scene.source !== 'composition' && !scene.file) {
    throw new Error(`${where}: a scene from ${scene.source} needs "file"`);
  }
  return scene;
}

export function parseCut(raw: unknown): Cut {
  if (!isObject(raw)) throw new Error('the cut must be a JSON object');
  const title = optString(raw, 'title', 'cut');
  if (!title) throw new Error('cut: "title" is required');
  if (!Array.isArray(raw.scenes) || raw.scenes.length === 0) throw new Error('cut: "scenes" must be a non-empty array');
  const scenes = raw.scenes.map(parseScene);
  const seen = new Set<string>();
  for (const s of scenes) {
    if (seen.has(s.id)) throw new Error(`cut: scene id "${s.id}" is used twice`);
    seen.add(s.id);
  }
  let music: MusicBed | undefined;
  if (raw.music !== undefined && raw.music !== null) {
    if (!isObject(raw.music)) throw new Error('cut: "music" must be an object');
    const file = optString(raw.music, 'file', 'music');
    if (!file) throw new Error('music: "file" is required');
    music = { file, volume: optNumber(raw.music, 'volume', 'music', 0, 1) };
  }
  return {
    title,
    format: raw.format === undefined ? '16:9' : oneOf(raw, 'format', FORMATS, 'cut'),
    fps: optNumber(raw, 'fps', 'cut', 1, 120),
    music,
    scenes,
  };
}
