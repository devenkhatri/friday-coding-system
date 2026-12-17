import { test } from 'vitest';
import assert from 'node:assert/strict';
import { docsRouter } from './docs.js';
import { attachmentsRouter } from './attachments.js';
import * as attachments from '../services/attachments.js';
import { makeOwner, makeProject, makeTask, cleanupProject, withApp } from '../test/fixtures.js';

// Two things every upload route owes the person: a plain 413 that names the
// limit when a file is too big, and a file type read from its extension when the
// browser labelled it generically.

const OVER = Buffer.alloc(attachments.MAX_BYTES + 1024);

test('an oversized reference upload is refused with a 413 that names the limits', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    await withApp(owner, [docsRouter], async base => {
      const res = await fetch(`${base}/api/projects/${projectId}/docs/upload`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf', 'x-filename': 'big.pdf' },
        body: OVER,
      });
      assert.equal(res.status, 413);
      const { error } = (await res.json()) as { error: string };
      assert.match(error, /files are limited to 25 MB/);
      assert.match(error, /audio and video in a brand kit can be up to 500 MB/);
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('an oversized task attachment is refused with the same 413', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    const taskId = makeTask(projectId, { title: 'Big file' }).id;
    await withApp(owner, [attachmentsRouter], async base => {
      const res = await fetch(`${base}/api/attachments?owner_kind=task&owner_id=${taskId}`, {
        method: 'POST',
        headers: { 'content-type': 'image/png', 'x-filename': 'big.png' },
        body: OVER,
      });
      assert.equal(res.status, 413);
      assert.equal(((await res.json()) as { error: string }).error, attachments.uploadLimitMessage());
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('a task attachment sent with a generic type is typed by its filename', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    const taskId = makeTask(projectId, { title: 'Fonts and audio' }).id;
    await withApp(owner, [attachmentsRouter], async base => {
      const cases: Array<[string, string, string]> = [
        ['Face.ttf', 'application/octet-stream', 'font/ttf'],
        ['Voice.wav', 'audio/x-wav', 'audio/wav'],
        ['Cut.mp4', 'application/octet-stream', 'video/mp4'],
      ];
      for (const [name, declared, expected] of cases) {
        const res = await fetch(`${base}/api/attachments?owner_kind=task&owner_id=${taskId}`, {
          method: 'POST',
          headers: { 'content-type': declared, 'x-filename': name },
          body: Buffer.from('bytes-' + name),
        });
        assert.equal(res.status, 200, name);
        assert.equal(((await res.json()) as { media_type: string }).media_type, expected, name);
      }
      const bad = await fetch(`${base}/api/attachments?owner_kind=task&owner_id=${taskId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-filename': 'run.exe' },
        body: Buffer.from('x'),
      });
      assert.equal(bad.status, 400);
    });
  } finally {
    cleanupProject(projectId);
  }
});
