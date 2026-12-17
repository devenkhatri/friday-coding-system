import { test } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { attachmentsRouter } from './attachments.js';
import * as attachments from '../services/attachments.js';
import { one } from '../db.js';
import { makeOwner, makeProject, cleanupProject, withApp } from '../test/fixtures.js';

// Audio and video stream to a temp file while they are hashed, so a 500 MB cut
// never sits in memory. What matters: one blob and one row on success, the blob
// shared on a repeat, and nothing left behind when the stream fails.

const count = () => one<{ c: number }>('SELECT COUNT(*) c FROM attachments')!.c;
const tmpFiles = () => (fs.existsSync(attachments.TMP_DIR) ? fs.readdirSync(attachments.TMP_DIR) : []);

async function upload(base: string, body: Buffer, mediaType: string, name: string, bucket: string) {
  return fetch(`${base}/api/attachments?owner_kind=bucket&bucket=${bucket}`, {
    method: 'POST',
    headers: { 'content-type': mediaType, 'x-filename': name },
    body: new Uint8Array(body),
  });
}

test('a streamed audio upload creates one blob and one row, and a repeat reuses the blob', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    const body = crypto.randomBytes(200_000);
    const sha = crypto.createHash('sha256').update(body).digest('hex');
    const before = count();
    await withApp(owner, [attachmentsRouter], async base => {
      const first = await upload(base, body, 'audio/mpeg', 'voice.mp3', crypto.randomUUID());
      assert.equal(first.status, 200);
      const a = (await first.json()) as { id: number; sha256: string; bytes: number; filename: string };
      assert.equal(a.sha256, sha);
      assert.equal(a.bytes, body.length);
      assert.equal(a.filename, 'voice.mp3');
      assert.equal(count(), before + 1);
      assert.deepEqual(tmpFiles(), [], 'the temp file is gone');

      const second = await upload(base, body, 'audio/mpeg', 'voice-again.mp3', crypto.randomUUID());
      const b = (await second.json()) as { id: number; sha256: string };
      assert.notEqual(b.id, a.id);
      assert.equal(b.sha256, sha);
      assert.equal(count(), before + 2);
      assert.deepEqual(tmpFiles(), []);

      const row = attachments.get(a.id)!;
      assert.deepEqual(attachments.readBlob(row), body);
      attachments.remove(a.id);
      attachments.remove(b.id);
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('an oversize media upload is refused with 413 before the body is read', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    const before = count();
    await withApp(owner, [attachmentsRouter], async base => {
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          `${base}/api/attachments?owner_kind=bucket&bucket=${crypto.randomUUID()}`,
          {
            method: 'POST',
            headers: {
              'content-type': 'video/mp4',
              'content-length': String(attachments.MAX_MEDIA_BYTES + 1),
            },
          },
          res => {
            res.resume();
            resolve(res.statusCode ?? 0);
            req.destroy();
          },
        );
        req.on('error', err => (req.destroyed ? undefined : reject(err)));
        req.write('x');
      });
      assert.equal(status, 413);
    });
    assert.equal(count(), before);
    assert.deepEqual(tmpFiles(), []);
  } finally {
    cleanupProject(projectId);
  }
});

test('an aborted media stream leaves no temp file and no row', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    const before = count();
    await withApp(owner, [attachmentsRouter], async base => {
      await new Promise<void>(resolve => {
        const req = http.request(`${base}/api/attachments?owner_kind=bucket&bucket=${crypto.randomUUID()}`, {
          method: 'POST',
          headers: { 'content-type': 'audio/wav', 'content-length': '1000000' },
        });
        req.on('error', () => resolve());
        req.write(crypto.randomBytes(50_000), () => setTimeout(() => req.destroy(), 100));
      });
      for (let i = 0; i < 50 && tmpFiles().length; i++) await new Promise(r => setTimeout(r, 50));
    });
    assert.deepEqual(tmpFiles(), []);
    assert.equal(count(), before);
  } finally {
    cleanupProject(projectId);
  }
});

test('an SVG is served sandboxed and unsniffed, so opening its URL runs no script', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    await withApp(owner, [attachmentsRouter], async base => {
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      const up = await upload(base, svg, 'image/svg+xml', 'logo.svg', crypto.randomUUID());
      assert.equal(up.status, 200);
      const a = (await up.json()) as { id: number };
      const res = await fetch(`${base}/api/attachments/${a.id}`);
      assert.equal(res.headers.get('content-type'), 'image/svg+xml');
      assert.equal(res.headers.get('content-security-policy'), 'sandbox');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      attachments.remove(a.id);
    });
  } finally {
    cleanupProject(projectId);
  }
});
