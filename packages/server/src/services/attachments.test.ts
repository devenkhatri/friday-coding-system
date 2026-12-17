import { test, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { run as exec } from '../db.js';
import * as attachments from './attachments.js';

// The store is content-addressed and shared between four features, so the two
// things worth pinning are that deduplication never loses a file another row still
// needs, and that a filename from a browser cannot escape the directory it lands in.

const made: string[] = [];
const tmpdir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-att-'));
  made.push(d);
  return d;
};

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  exec(`DELETE FROM attachments WHERE filename LIKE 'test-%' OR filename LIKE '%.png' OR filename LIKE '%.txt'`);
});

const png = (marker: string) => Buffer.from(`fake-png-${marker}`);

test('the same bytes stored twice are one blob and two rows', () => {
  const bucket = crypto.randomUUID();
  const a = attachments.save({
    data: png('same'),
    filename: 'shot.png',
    mediaType: 'image/png',
    ownerKind: 'bucket',
    bucket,
    userId: 1,
  });
  const b = attachments.save({
    data: png('same'),
    filename: 'copy.png',
    mediaType: 'image/png',
    ownerKind: 'bucket',
    bucket,
    userId: 1,
  });
  assert.equal(a.sha256, b.sha256);
  assert.notEqual(a.id, b.id);

  // Deleting one must leave the other readable: the blob only goes with the last row.
  attachments.remove(a.id);
  assert.deepEqual(attachments.readBlob(attachments.get(b.id)!), png('same'));

  attachments.remove(b.id);
  assert.equal(attachments.get(b.id), null);
});

test('a file type that is not on the list is refused', () => {
  assert.throws(
    () =>
      attachments.save({
        data: Buffer.from('MZ'),
        filename: 'x.exe',
        mediaType: 'application/x-msdownload',
        ownerKind: 'bucket',
        bucket: crypto.randomUUID(),
        userId: 1,
      }),
    /cannot be attached/,
  );
});

test('an empty file is refused rather than stored', () => {
  assert.throws(
    () =>
      attachments.save({
        data: Buffer.alloc(0),
        filename: 'x.png',
        mediaType: 'image/png',
        ownerKind: 'bucket',
        bucket: crypto.randomUUID(),
        userId: 1,
      }),
    /empty/,
  );
});

test('a filename cannot climb out of the directory it is staged into', () => {
  const bucket = crypto.randomUUID();
  const a = attachments.save({
    data: png('evil'),
    filename: '../../../etc/passwd.png',
    mediaType: 'image/png',
    ownerKind: 'bucket',
    bucket,
    userId: 1,
  });
  assert.ok(!a.filename.includes('..'), `filename should be flattened, got ${a.filename}`);
  assert.ok(!a.filename.includes('/') && !a.filename.includes('\\'));

  const dir = tmpdir();
  attachments.stage([a], dir);
  // Everything written stayed inside the directory it was given.
  assert.deepEqual(fs.readdirSync(dir), [a.filename]);
});

test('two files with the same name are staged side by side, not one over the other', () => {
  const bucket = crypto.randomUUID();
  const a = attachments.save({
    data: png('one'),
    filename: 'screenshot.png',
    mediaType: 'image/png',
    ownerKind: 'bucket',
    bucket,
    userId: 1,
  });
  const b = attachments.save({
    data: png('two'),
    filename: 'screenshot.png',
    mediaType: 'image/png',
    ownerKind: 'bucket',
    bucket,
    userId: 1,
  });

  const dir = tmpdir();
  const lines = attachments.stage([a, b], dir);
  assert.equal(lines.length, 2);
  assert.equal(fs.readdirSync(dir).length, 2, 'the second must not overwrite the first');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'screenshot.png')), png('one'));
  assert.deepEqual(fs.readFileSync(path.join(dir, 'screenshot-2.png')), png('two'));
});

test('files uploaded before a task exists are re-owned to it', () => {
  const bucket = crypto.randomUUID();
  attachments.save({
    data: png('a'),
    filename: 'a.png',
    mediaType: 'image/png',
    ownerKind: 'bucket',
    bucket,
    userId: 1,
  });
  attachments.save({
    data: png('b'),
    filename: 'b.png',
    mediaType: 'image/png',
    ownerKind: 'bucket',
    bucket,
    userId: 1,
  });
  assert.equal(attachments.listBucket(bucket).length, 2);

  assert.equal(attachments.adopt(bucket, 'task', 4242), 2);
  assert.equal(attachments.listBucket(bucket).length, 0, 'nothing should still be held against the token');
  assert.equal(attachments.listFor('task', 4242).length, 2);
  exec('DELETE FROM attachments WHERE owner_kind = ? AND owner_id = ?', 'task', 4242);
});

test('listFor narrows to a kind on request but still returns everything by default', () => {
  const bucket = crypto.randomUUID();
  const input = attachments.save({
    data: png('in'),
    filename: 'a.png',
    mediaType: 'image/png',
    ownerKind: 'bucket',
    bucket,
    userId: 1,
    kind: 'input',
  });
  const evidence = attachments.save({
    data: png('ev'),
    filename: 'b.png',
    mediaType: 'image/png',
    ownerKind: 'bucket',
    bucket,
    userId: 1,
    kind: 'evidence',
  });
  attachments.adopt(bucket, 'task', 4343);

  assert.deepEqual(
    attachments
      .listFor('task', 4343)
      .map(a => a.id)
      .sort(),
    [input.id, evidence.id].sort(),
  );
  assert.deepEqual(
    attachments.listFor('task', 4343, 'input').map(a => a.id),
    [input.id],
  );
  assert.deepEqual(
    attachments.listFor('task', 4343, 'evidence').map(a => a.id),
    [evidence.id],
  );
  exec('DELETE FROM attachments WHERE owner_kind = ? AND owner_id = ?', 'task', 4343);
});

test('the prompt section is empty when nothing was attached, so no stray heading appears', () => {
  assert.equal(attachments.promptSection([]), '');
  assert.match(attachments.promptSection(['- /tmp/x.png (image/png)']), /Attached files/);
});

test('the brand-kit types are accepted, each with its own extension', () => {
  const types: Record<string, string> = {
    'image/svg+xml': '.svg',
    'font/ttf': '.ttf',
    'font/otf': '.otf',
    'font/woff2': '.woff2',
    'audio/mpeg': '.mp3',
    'audio/wav': '.wav',
    'audio/mp4': '.m4a',
    'video/quicktime': '.mov',
  };
  for (const [mediaType, ext] of Object.entries(types)) {
    assert.ok(attachments.isAllowed(mediaType), mediaType);
    const saved = attachments.save({
      data: Buffer.from(`bytes of ${mediaType}`),
      filename: 'asset',
      mediaType,
      ownerKind: 'bucket',
      bucket: crypto.randomUUID(),
      userId: 1,
    });
    assert.ok(saved.filename.endsWith(ext), `${saved.filename} should end in ${ext}`);
    attachments.remove(saved.id);
  }
});

test('capFor gives audio and video the media cap and everything else the small one', () => {
  assert.equal(attachments.capFor('audio/mpeg'), attachments.MAX_MEDIA_BYTES);
  assert.equal(attachments.capFor('video/quicktime'), attachments.MAX_MEDIA_BYTES);
  assert.equal(attachments.capFor('image/svg+xml'), attachments.MAX_BYTES);
  assert.equal(attachments.capFor('application/pdf'), attachments.MAX_BYTES);
});

test('a document over the small cap is refused, and saveFile deletes a file it refuses', () => {
  assert.throws(
    () =>
      attachments.save({
        data: Buffer.alloc(attachments.MAX_BYTES + 1),
        filename: 'big.pdf',
        mediaType: 'application/pdf',
        ownerKind: 'bucket',
        bucket: crypto.randomUUID(),
        userId: 1,
      }),
    /limited to 25 MB/,
  );
  const tmp = path.join(tmpdir(), 'upload');
  fs.writeFileSync(tmp, 'MZ');
  assert.throws(
    () =>
      attachments.saveFile(tmp, 'a'.repeat(64), {
        filename: 'x.exe',
        mediaType: 'application/x-msdownload',
        ownerKind: 'bucket',
        bucket: crypto.randomUUID(),
        userId: 1,
      }),
    /cannot be attached/,
  );
  assert.equal(fs.existsSync(tmp), false, 'a refused temp file is deleted');
});
