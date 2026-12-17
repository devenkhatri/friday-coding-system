import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { PNG } from 'pngjs';
import { insert, run as exec } from '../db.js';
import { nowIso, HttpError } from '../util.js';
import * as evidence from './evidence.js';
import * as compare from './evidenceCompare.js';

// Two recordings of a flow, paired by step name, with the stills that really
// changed marked - and only those.

let projectId = 0;
let taskId = 0;
let otherTaskId = 0;
let worktree = '';
const made: string[] = [];

// A solid still, optionally with a patch of pixels painted a second colour.
function still(
  w: number,
  h: number,
  rgb: [number, number, number],
  patch?: { x: number; y: number; w: number; h: number; rgb: [number, number, number] },
): Buffer {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const inPatch = patch && x >= patch.x && x < patch.x + patch.w && y >= patch.y && y < patch.y + patch.h;
      const c = inPatch ? patch.rgb : rgb;
      const i = (y * w + x) * 4;
      png.data[i] = c[0];
      png.data[i + 1] = c[1];
      png.data[i + 2] = c[2];
      png.data[i + 3] = 255;
    }
  return PNG.sync.write(png);
}

beforeEach(() => {
  const ownerId = insert('users', {
    email: `cmp-${crypto.randomUUID()}@x.com`,
    name: 'O',
    password_hash: null,
    role: 'owner',
    avatar_color: '#000',
    created_at: nowIso(),
  });
  projectId = insert('projects', {
    name: `CMP ${crypto.randomUUID()}`,
    dir: '/tmp/x',
    created_by: ownerId,
    created_at: nowIso(),
  });
  const mk = () =>
    insert('tasks', {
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
  taskId = mk();
  otherTaskId = mk();
  worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-cmp-'));
  made.push(worktree);
});

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  exec('DELETE FROM projects WHERE id = ?', projectId);
});

function recordSet(task: number, name: string, steps: { name: string; png?: Buffer }[]): evidence.EvidenceSet {
  const dir = path.join(worktree, name);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    flow: 'Menu opens',
    steps: steps.map((s, i) => {
      if (s.png) fs.writeFileSync(path.join(dir, `${i}.png`), s.png);
      return { name: s.name, screenshot: s.png ? `${i}.png` : undefined };
    }),
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return evidence.collectSet(
    { taskId: task, runId: 1, stageId: 'verify', stageTitle: 'Verify', round: null, worktree },
    { dir: name },
  ).set!;
}

test('steps pair by name; an identical still is unchanged, a repainted one is changed, a cursor-sized blip is not', () => {
  const base = still(40, 40, [30, 30, 30]);
  const before = recordSet(taskId, 'a', [
    { name: 'Open dashboard', png: base },
    { name: 'Click the profile button', png: base },
    { name: 'Menu shows Settings', png: still(40, 40, [30, 30, 30]) },
    { name: 'Gone in the rerun', png: base },
  ]);
  const after = recordSet(taskId, 'b', [
    { name: 'Open dashboard', png: still(40, 40, [30, 30, 30]) }, // same bytes
    {
      name: 'Click the profile button',
      png: still(40, 40, [30, 30, 30], { x: 0, y: 0, w: 1, h: 1, rgb: [255, 255, 255] }),
    }, // one pixel of 1600
    {
      name: 'Menu shows Settings',
      png: still(40, 40, [30, 30, 30], { x: 10, y: 10, w: 20, h: 20, rgb: [200, 40, 40] }),
    }, // a quarter repainted
    { name: 'New in the rerun', png: base },
  ]);

  const rows = compare.compareSets(before, after);
  assert.deepEqual(
    rows.map(r => [r.name, r.before != null, r.after != null, r.changed]),
    [
      ['Open dashboard', true, true, false],
      ['Click the profile button', true, true, false],
      ['Menu shows Settings', true, true, true],
      ['New in the rerun', false, true, null],
      ['Gone in the rerun', true, false, null],
    ],
  );
  assert.equal(rows[0].diff, 0);
  assert.ok(
    rows[1].diff! > 0 && rows[1].diff! < compare.CHANGED_THRESHOLD,
    `a single pixel is below the threshold, got ${rows[1].diff}`,
  );
  assert.ok(rows[2].diff! > 0.2, `a quarter repainted is well above it, got ${rows[2].diff}`);
});

test('stills of different sizes, or a step without a still, are handled without a crash', () => {
  const before = recordSet(taskId, 'a', [{ name: 'Open', png: still(20, 20, [0, 0, 0]) }, { name: 'No still' }]);
  const after = recordSet(taskId, 'b', [{ name: 'Open', png: still(40, 20, [0, 0, 0]) }, { name: 'No still' }]);
  const rows = compare.compareSets(before, after);
  assert.deepEqual(
    rows.map(r => [r.name, r.changed, r.diff]),
    [
      ['Open', true, 1],
      ['No still', null, null],
    ],
  );
});

test('a set from another task cannot be compared through this one', () => {
  const mine = recordSet(taskId, 'a', [{ name: 'Open', png: still(4, 4, [0, 0, 0]) }]);
  const theirs = recordSet(otherTaskId, 'b', [{ name: 'Open', png: still(4, 4, [0, 0, 0]) }]);
  assert.throws(
    () => compare.compare(taskId, mine.id, theirs.id),
    (e: any) => e instanceof HttpError && e.status === 404,
  );
  assert.equal(compare.compare(taskId, mine.id, mine.id).steps[0].changed, false);
});

test('pinning a baseline measures every later recording of the flow against it, and unpinning clears the drift', () => {
  const first = recordSet(taskId, 'one', [
    { name: 'Open', png: still(20, 20, [0, 0, 0]) },
    { name: 'Menu', png: still(20, 20, [0, 0, 255]) },
  ]);
  const second = recordSet(taskId, 'two', [
    { name: 'Open', png: still(20, 20, [0, 0, 0]) },
    { name: 'Menu', png: still(20, 20, [0, 0, 255], { x: 0, y: 0, w: 10, h: 10, rgb: [255, 0, 0] }) },
  ]);
  assert.deepEqual(
    [first.baseline, first.drift, second.drift],
    [false, null, null],
    'nothing is measured until a baseline is pinned',
  );

  const pinned = compare.setBaseline(taskId, first.id, true);
  const byId = (id: number) => pinned.find(s => s.id === id)!;
  assert.deepEqual(
    {
      first: [byId(first.id).baseline, byId(first.id).drift],
      second: [byId(second.id).baseline, byId(second.id).drift],
    },
    {
      first: [true, null],
      second: [false, { baseline_id: first.id, changed: 1, compared: 2 }],
    },
  );

  // A recording that lands after the pin is measured on the way in.
  const third = recordSet(taskId, 'three', [
    { name: 'Open', png: still(20, 20, [0, 0, 0]) },
    { name: 'Menu', png: still(20, 20, [0, 0, 255]) },
  ]);
  assert.deepEqual(third.drift, { baseline_id: first.id, changed: 0, compared: 2 });

  // Moving the pin to the second recording: the first is earlier than the new
  // baseline, so it has no drift; the third is measured against the second.
  const moved = compare.setBaseline(taskId, second.id, true);
  assert.deepEqual(
    moved
      .map(s => [s.id, s.baseline, s.drift?.baseline_id ?? null, s.drift?.changed ?? null])
      .sort((a, b) => Number(a[0]) - Number(b[0])),
    [
      [first.id, false, null, null],
      [second.id, true, null, null],
      [third.id, false, second.id, 1],
    ],
  );

  const cleared = compare.setBaseline(taskId, second.id, false);
  assert.ok(cleared.every(s => !s.baseline && s.drift === null));
  assert.throws(
    () => compare.setBaseline(otherTaskId, first.id, true),
    (e: any) => e instanceof HttpError && e.status === 404,
  );
});
