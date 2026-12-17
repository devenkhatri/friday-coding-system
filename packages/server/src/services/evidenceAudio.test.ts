import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { insert, run as exec } from '../db.js';
import { nowIso } from '../util.js';
import * as evidence from './evidence.js';
import * as compare from './evidenceCompare.js';

// The audio fingerprint end to end: the template's pure helper, the manifest it
// feeds, and what the evidence set and its comparison make of it.

interface Scene {
  id: string;
  title: string;
  kind: string;
  duration: number;
  source: string;
  file?: string;
  voice?: string;
  volume?: number;
}
interface CutLike {
  title: string;
  format: string;
  music?: { file: string; volume?: number };
  scenes: Scene[];
}
interface Fingerprint {
  scenes: Record<string, string>;
  track: string;
}
type Fingerprinter = (
  cut: CutLike,
  windows: { scene: Scene; start: number; frames: number }[],
  fps: number,
  hashFile: (rel: string) => string,
) => Fingerprint;

// The template is plain TypeScript for Node's type stripping and is not part of
// this package's compilation, so it is loaded by URL.
const templateAudio = pathToFileURL(path.resolve(__dirname, '../../video-template/src/audio.ts')).href;
async function loadFingerprint(): Promise<Fingerprinter> {
  const mod = (await import(/* @vite-ignore */ templateAudio)) as { audioFingerprint: Fingerprinter };
  return mod.audioFingerprint;
}

const scene = (id: string, extra: Partial<Scene> = {}): Scene => ({
  id,
  title: `Scene ${id}`,
  kind: 'title',
  duration: 2,
  source: 'composition',
  ...extra,
});
const cutWith = (music: CutLike['music']): CutLike => ({
  title: 'Launch',
  format: '16:9',
  music,
  scenes: [scene('01', { voice: 'gen/v1.mp3' }), scene('02', { voice: 'gen/v2.mp3' }), scene('03')],
});
const windows = (cut: CutLike) => cut.scenes.map((s, i) => ({ scene: s, start: i * 60, frames: 60 }));
const hashOf = (files: Record<string, string>) => (rel: string) =>
  crypto
    .createHash('sha256')
    .update(files[rel] ?? '')
    .digest('hex');

test('the fingerprint is stable, and a new music file moves every scene and the track', async () => {
  const fp = await loadFingerprint();
  const files = { 'gen/v1.mp3': 'a', 'gen/v2.mp3': 'b', 'gen/m1.mp3': 'm1', 'gen/m2.mp3': 'm2' };
  const one = cutWith({ file: 'gen/m1.mp3' });
  const first = fp(one, windows(one), 30, hashOf(files));
  assert.deepEqual(fp(one, windows(one), 30, hashOf(files)), first);
  assert.match(first.track, /^[0-9a-f]{16}$/);

  const two = cutWith({ file: 'gen/m2.mp3' });
  const swapped = fp(two, windows(two), 30, hashOf(files));
  for (const id of ['01', '02', '03']) assert.notEqual(swapped.scenes[id], first.scenes[id]);
  assert.notEqual(swapped.track, first.track);

  const quieter = cutWith({ file: 'gen/m1.mp3', volume: 0.2 });
  assert.notEqual(fp(quieter, windows(quieter), 30, hashOf(files)).track, first.track);
});

test('changing one voice line moves only that scene and the track', async () => {
  const fp = await loadFingerprint();
  const cut = cutWith({ file: 'gen/m1.mp3' });
  const a = fp(cut, windows(cut), 30, hashOf({ 'gen/v1.mp3': 'a', 'gen/v2.mp3': 'b', 'gen/m1.mp3': 'm' }));
  const b = fp(cut, windows(cut), 30, hashOf({ 'gen/v1.mp3': 'a', 'gen/v2.mp3': 'CHANGED', 'gen/m1.mp3': 'm' }));
  assert.equal(b.scenes['01'], a.scenes['01']);
  assert.notEqual(b.scenes['02'], a.scenes['02']);
  assert.equal(b.scenes['03'], a.scenes['03']);
  assert.notEqual(b.track, a.track);
});

test('a muted clip contributes no sound, an unmuted one does', async () => {
  const fp = await loadFingerprint();
  const files = { 'rec/c.mp4': 'clip' };
  const make = (volume?: number): CutLike => ({
    title: 'T',
    format: '16:9',
    scenes: [scene('01', { kind: 'clip', source: 'recording', file: 'rec/c.mp4', volume })],
  });
  const muted = fp(make(), windows(make()), 30, hashOf(files));
  const zero = fp(make(0), windows(make(0)), 30, hashOf(files));
  const loud = fp(make(0.8), windows(make(0.8)), 30, hashOf(files));
  assert.equal(muted.scenes['01'], zero.scenes['01']);
  assert.notEqual(loud.scenes['01'], muted.scenes['01']);
});

// ---- the set and its comparison ----

let projectId = 0;
let taskId = 0;
let worktree = '';
const made: string[] = [];

beforeEach(() => {
  const ownerId = insert('users', {
    email: `aud-${crypto.randomUUID()}@x.com`,
    name: 'O',
    password_hash: null,
    role: 'owner',
    avatar_color: '#000',
    created_at: nowIso(),
  });
  projectId = insert('projects', {
    name: `AUD ${crypto.randomUUID()}`,
    dir: '/tmp/x',
    created_by: ownerId,
    created_at: nowIso(),
  });
  taskId = insert('tasks', {
    project_id: projectId,
    parent_id: null,
    title: 'T',
    description: '',
    status: 'done',
    priority: 'P2',
    assignee_id: null,
    workflow_id: null,
    due_date: null,
    position: 0,
    created_by: ownerId,
    created_at: nowIso(),
    updated_at: null,
  });
  worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-aud-'));
  made.push(worktree);
});

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  exec('DELETE FROM projects WHERE id = ?', projectId);
});

function record(name: string, manifest: Record<string, unknown>): evidence.EvidenceSet {
  const dir = path.join(worktree, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ flow: 'Launch', ...manifest }));
  return evidence.collectSet(
    { taskId, runId: 1, stageId: 'video', stageTitle: 'Video', round: null, worktree },
    { dir: name },
  ).set!;
}
const steps = (hashes: (string | undefined)[]) => hashes.map((h, i) => ({ name: `0${i + 1} Scene`, audio_hash: h }));

test('collection carries the scene and track fingerprints and drops malformed ones', () => {
  const set = record('a', {
    audio_hash: 'aaaaaaaaaaaaaaaa',
    steps: [
      { name: '01 One', audio_hash: 'bbbbbbbbbbbbbbbb' },
      { name: '02 Two', audio_hash: 'not hex' },
      { name: '03' },
    ],
  });
  assert.equal(set.audio_hash, 'aaaaaaaaaaaaaaaa');
  assert.deepEqual(
    set.steps.map(s => s.audio_hash),
    ['bbbbbbbbbbbbbbbb', undefined, undefined],
  );
  assert.equal(evidence.get(set.id)!.audio_hash, 'aaaaaaaaaaaaaaaa');
});

test('a manifest without fingerprints yields a set without them, and its comparison is unknown, not unchanged', () => {
  const a = record('a', { steps: steps([undefined, undefined]) });
  const b = record('b', { steps: steps([undefined, undefined]) });
  assert.equal(a.audio_hash, undefined);
  const c = compare.compare(taskId, a.id, b.id);
  assert.equal(c.audio_changed, null);
  assert.deepEqual(
    c.steps.map(s => s.audio_changed),
    [null, null],
  );
});

test('a music-only follow-up changes every scene and the track', () => {
  const a = record('a', { audio_hash: 'aaaaaaaaaaaaaaaa', steps: steps(['11111111', '22222222']) });
  const b = record('b', { audio_hash: 'bbbbbbbbbbbbbbbb', steps: steps(['33333333', '44444444']) });
  const c = compare.compare(taskId, a.id, b.id);
  assert.equal(c.audio_changed, true);
  assert.deepEqual(
    c.steps.map(s => s.audio_changed),
    [true, true],
  );
  assert.equal(compare.compare(taskId, a.id, a.id).audio_changed, false);
});
