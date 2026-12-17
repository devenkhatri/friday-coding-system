import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeOwner, makeProject, cleanupProject } from '../../test/fixtures.js';
import * as docs from '../docs.js';
import * as portability from './index.js';

// A bundle carries its files inline, so it can carry only so many bytes. What is
// over the budget is listed as omitted with a warning - never dropped without a
// word - and the export limit and the import limit are derived from one another.

let ownerId = 0;
let projectId = 0;
const cleanup: number[] = [];

beforeEach(() => {
  ownerId = makeOwner().id;
  projectId = makeProject({ owner: ownerId, name: `Limits ${crypto.randomUUID().slice(0, 8)}` }).id;
  cleanup.push(projectId);
});

afterEach(() => {
  for (const id of cleanup.splice(0)) cleanupProject(id);
});

function name(): string {
  return `Imported ${crypto.randomUUID().slice(0, 8)}`;
}

test('an export always fits the import limit that receives it', () => {
  assert.ok(portability.INLINE_BUDGET_BYTES * 1.4 < portability.MAX_EXPORT_BYTES, 'base64 of a full budget fits');
  assert.ok(portability.IMPORT_MAX_BYTES > portability.MAX_EXPORT_BYTES);
  assert.match(portability.importLimitMessage(), /import limit/);
});

test('a file over the budget travels as an omitted entry with a warning, and the import says so', () => {
  docs.create(projectId, {
    title: 'Small',
    data: Buffer.from('tiny'),
    filename: 'a.png',
    mediaType: 'image/png',
    userId: ownerId,
  });
  docs.create(projectId, {
    title: 'Large',
    data: Buffer.alloc(64, 1),
    filename: 'b.png',
    mediaType: 'image/png',
    userId: ownerId,
  });

  const payload: any = portability.exportProject(projectId, { budget: new portability.FileBudget(32) }).payload;
  const bySlug = Object.fromEntries(payload.docs.map((d: any) => [d.slug, d]));
  assert.equal(Buffer.from(bySlug.small.data_base64, 'base64').toString(), 'tiny');
  assert.equal(bySlug.large.data_base64, '');
  assert.match(bySlug.large.omitted, /Upload it again/);
  assert.equal(payload.warnings.length, 1);
  assert.match(payload.warnings[0], /@doc:large/);

  const res = portability.importProject(payload, ownerId, { name: name() });
  cleanup.push(res.project_id);
  assert.ok(docs.bySlug(res.project_id, 'small'));
  assert.equal(docs.bySlug(res.project_id, 'large'), null);
  assert.ok(res.notes.some(n => /document "Large" was left out of this export/.test(n)));
});

test('a brand video bigger than the old 110 MB import limit exports and imports whole', () => {
  const size = 130 * 1024 * 1024;
  const tmp = path.join(os.tmpdir(), `friday-sparse-${crypto.randomUUID()}.mp4`);
  const fd = fs.openSync(tmp, 'w');
  fs.ftruncateSync(fd, size);
  fs.closeSync(fd);
  const hash = crypto.createHash('sha256');
  const zeros = Buffer.alloc(8 * 1024 * 1024);
  for (let left = size; left > 0; left -= zeros.length) hash.update(zeros.subarray(0, Math.min(left, zeros.length)));
  docs.createFromFile(projectId, {
    tempPath: tmp,
    sha256: hash.digest('hex'),
    title: 'Intro cut',
    filename: 'intro.mp4',
    mediaType: 'video/mp4',
    userId: ownerId,
    kind: 'brand',
    part: 'footage',
  });

  const { payload } = portability.exportProject(projectId);
  assert.equal(payload.warnings, undefined);
  const json = JSON.stringify(payload);
  assert.ok(json.length > 110 * 1024 * 1024, 'over the old limit');
  assert.ok(json.length <= portability.IMPORT_MAX_BYTES, 'inside the new one');

  const res = portability.importProject(JSON.parse(json), ownerId, { name: name() });
  cleanup.push(res.project_id);
  assert.equal(docs.byteSize(docs.bySlug(res.project_id, 'intro-cut')!), size);
}, 120_000);
