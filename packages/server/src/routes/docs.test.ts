import { test } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { docsRouter } from './docs.js';
import { attachmentsRouter } from './attachments.js';
import * as attachments from '../services/attachments.js';
import * as docs from '../services/docs.js';
import { makeOwner, makeUser, makeProject, joinProject, cleanupProject, withApp } from '../test/fixtures.js';

// The HTTP layer: raw-body uploads with the name in a header, membership on every
// route, and a doc's file served through the same attachments route the web
// already uses for task files.

const json = (method: string, body: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test('a member writes a note, sees it listed with its content, edits it and deletes it', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    await withApp(owner, [docsRouter, attachmentsRouter], async base => {
      const created = await fetch(
        `${base}/api/projects/${projectId}/docs`,
        json('POST', {
          title: 'Coding standards',
          description: 'How we write TypeScript here',
          content: '# Standards\n- no any',
        }),
      );
      assert.equal(created.status, 200);
      const doc = await created.json();
      assert.equal(doc.slug, 'coding-standards');
      assert.equal(doc.editable, true);

      const listed = await (await fetch(`${base}/api/projects/${projectId}/docs`)).json();
      assert.deepEqual(
        listed.docs.map((d: any) => d.slug),
        ['coding-standards'],
      );

      const detail = await (await fetch(`${base}/api/docs/${doc.id}`)).json();
      assert.equal(detail.content, '# Standards\n- no any');

      const edited = await (
        await fetch(
          `${base}/api/docs/${doc.id}`,
          json('PUT', { content: '# Standards\n- no any\n- tests first', description: 'House style' }),
        )
      ).json();
      assert.equal(edited.description, 'House style');
      assert.equal(
        (await (await fetch(`${base}/api/docs/${doc.id}`)).json()).content,
        '# Standards\n- no any\n- tests first',
      );

      const bad = await fetch(`${base}/api/docs/${doc.id}`, json('PUT', { slug: 'Has Spaces' }));
      assert.equal(bad.status, 400);

      assert.equal((await fetch(`${base}/api/docs/${doc.id}`, { method: 'DELETE' })).status, 200);
      assert.equal((await fetch(`${base}/api/docs/${doc.id}`)).status, 404);
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('an upload is the raw body with its name in a header, titled after the file unless told otherwise', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    await withApp(owner, [docsRouter, attachmentsRouter], async base => {
      const res = await fetch(
        `${base}/api/projects/${projectId}/docs/upload?description=${encodeURIComponent('Real rows')}`,
        {
          method: 'POST',
          headers: { 'content-type': 'text/csv', 'x-filename': 'Sample Rows.csv' },
          body: 'id,name\n1,a\n',
        },
      );
      assert.equal(res.status, 200);
      const doc = await res.json();
      assert.equal(doc.title, 'Sample Rows');
      assert.equal(doc.slug, 'sample-rows');
      assert.equal(doc.description, 'Real rows');
      assert.equal(doc.media_type, 'text/csv');
      assert.equal(doc.filename, 'Sample Rows.csv');

      // The file itself comes back through the attachments route, as task files do.
      const file = await fetch(`${base}/api/attachments/${doc.attachment_id}`);
      assert.equal(file.status, 200);
      assert.equal(file.headers.get('content-type'), 'text/csv');
      assert.equal(await file.text(), 'id,name\n1,a\n');

      const titled = await (
        await fetch(`${base}/api/projects/${projectId}/docs/upload?title=${encodeURIComponent('Brand kit')}`, {
          method: 'POST',
          headers: { 'content-type': 'image/png', 'x-filename': 'kit.png' },
          body: 'fake-png',
        })
      ).json();
      assert.equal(titled.title, 'Brand kit');
      assert.equal(titled.editable, false);
      assert.equal((await fetch(`${base}/api/docs/${titled.id}`, json('PUT', { content: 'x' }))).status, 400);

      const refused = await fetch(`${base}/api/projects/${projectId}/docs/upload`, {
        method: 'POST',
        headers: { 'content-type': 'application/zip', 'x-filename': 'a.zip' },
        body: 'PK',
      });
      assert.equal(refused.status, 400);
      assert.equal((await (await fetch(`${base}/api/projects/${projectId}/docs`)).json()).docs.length, 2);
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('replacing the file swaps the attachment and keeps the slug', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    await withApp(owner, [docsRouter, attachmentsRouter], async base => {
      const doc = await (
        await fetch(`${base}/api/projects/${projectId}/docs/upload?title=Design`, {
          method: 'POST',
          headers: { 'content-type': 'image/png', 'x-filename': 'v1.png' },
          body: 'png-v1',
        })
      ).json();
      const replaced = await (
        await fetch(`${base}/api/docs/${doc.id}/file`, {
          method: 'PUT',
          headers: { 'content-type': 'application/pdf', 'x-filename': 'v2.pdf' },
          body: '%PDF-v2',
        })
      ).json();
      assert.equal(replaced.slug, 'design');
      assert.equal(replaced.media_type, 'application/pdf');
      assert.notEqual(replaced.attachment_id, doc.attachment_id);
      assert.equal((await fetch(`${base}/api/attachments/${doc.attachment_id}`)).status, 404, 'the old file is gone');
      assert.equal(await (await fetch(`${base}/api/attachments/${replaced.attachment_id}`)).text(), '%PDF-v2');
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('someone outside the project cannot see, change or fetch its documents', async () => {
  const owner = makeOwner().id;
  const stranger = makeUser().id;
  const projectId = makeProject({ owner }).id;
  try {
    let docId = 0;
    let attachmentId = 0;
    await withApp(owner, [docsRouter, attachmentsRouter], async base => {
      const doc = await (
        await fetch(`${base}/api/projects/${projectId}/docs`, json('POST', { title: 'Private', content: 'secret' }))
      ).json();
      docId = doc.id;
      attachmentId = doc.attachment_id;
    });
    await withApp(stranger, [docsRouter, attachmentsRouter], async base => {
      // requireProject answers 404 to a non-member, so the project's existence is not revealed either.
      assert.equal((await fetch(`${base}/api/projects/${projectId}/docs`)).status, 404);
      assert.equal(
        (await fetch(`${base}/api/projects/${projectId}/docs`, json('POST', { title: 'Mine', content: 'x' }))).status,
        404,
      );
      assert.equal((await fetch(`${base}/api/docs/${docId}`)).status, 404);
      assert.equal((await fetch(`${base}/api/docs/${docId}`, json('PUT', { title: 'Renamed' }))).status, 404);
      assert.equal((await fetch(`${base}/api/docs/${docId}`, { method: 'DELETE' })).status, 404);
      assert.equal((await fetch(`${base}/api/attachments/${attachmentId}`)).status, 404);
    });
    // A member of the project reads it fine.
    const member = makeUser().id;
    joinProject(projectId, member);
    await withApp(member, [docsRouter, attachmentsRouter], async base => {
      assert.equal((await fetch(`${base}/api/docs/${docId}`)).status, 200);
      assert.equal(await (await fetch(`${base}/api/attachments/${attachmentId}`)).text(), 'secret');
    });
  } finally {
    cleanupProject(projectId);
  }
});

// docs/workflow-simplification-plan.md, Phase 4: a document says what it is for,
// and a plan carries the derived block the Plans section renders from.
test('a note, an upload and an edit all round trip the kind, and a plan starts out not broken down', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    await withApp(owner, [docsRouter, attachmentsRouter], async base => {
      const plan = await (
        await fetch(
          `${base}/api/projects/${projectId}/docs`,
          json('POST', { title: 'Queue plan', content: '# Phase 1', kind: 'plan' }),
        )
      ).json();
      assert.equal(plan.kind, 'plan');
      assert.equal(plan.umbrella_task_id, null);
      assert.equal(plan.plan_state, 'not_broken_down');
      assert.equal(plan.umbrella, null);
      assert.equal(plan.breaking_session_id, null);

      // No kind at all is a reference, so every document that already exists keeps reading as one.
      const reference = await (
        await fetch(`${base}/api/projects/${projectId}/docs`, json('POST', { title: 'House style', content: 'x' }))
      ).json();
      assert.equal(reference.kind, 'reference');

      // A kind nobody recognises is not an error; it reads as a reference.
      const nonsense = await (
        await fetch(
          `${base}/api/projects/${projectId}/docs`,
          json('POST', { title: 'Odd', content: 'x', kind: 'blueprint' }),
        )
      ).json();
      assert.equal(nonsense.kind, 'reference');

      const uploaded = await (
        await fetch(`${base}/api/projects/${projectId}/docs/upload?title=Roadmap&kind=plan`, {
          method: 'POST',
          headers: { 'content-type': 'text/markdown', 'x-filename': 'roadmap.md' },
          body: '# Roadmap',
        })
      ).json();
      assert.equal(uploaded.kind, 'plan');

      // A reference promoted to a plan later, which is how a document uploaded
      // before anybody knew it was a plan gets into the Plans section.
      const promoted = await (await fetch(`${base}/api/docs/${reference.id}`, json('PUT', { kind: 'plan' }))).json();
      assert.equal(promoted.kind, 'plan');
      assert.equal(promoted.plan_state, 'not_broken_down');

      const listed = await (await fetch(`${base}/api/projects/${projectId}/docs`)).json();
      assert.deepEqual(
        listed.docs
          .filter((d: any) => d.kind === 'plan')
          .map((d: any) => d.title)
          .sort(),
        ['House style', 'Queue plan', 'Roadmap'],
      );
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('brand documents carry a part over HTTP and brand-notes is created once', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    await withApp(owner, [docsRouter, attachmentsRouter], async base => {
      const up = await fetch(`${base}/api/projects/${projectId}/docs/upload?title=Logo&kind=brand&part=logo`, {
        method: 'POST',
        headers: { 'content-type': 'image/png', 'x-filename': 'logo.png' },
        body: Buffer.from('png'),
      });
      assert.equal(up.status, 200);
      const logo = await up.json();
      assert.equal(logo.part, 'logo');

      const bad = await fetch(`${base}/api/projects/${projectId}/docs`, json('POST', { title: 'R', part: 'logo' }));
      assert.equal(bad.status, 400);

      const patched = await fetch(`${base}/api/docs/${logo.id}`, json('PUT', { part: 'wordmark' }));
      assert.equal((await patched.json()).part, 'wordmark');
      const refused = await fetch(`${base}/api/docs/${logo.id}`, json('PUT', { part: 'nope' }));
      assert.equal(refused.status, 400);

      const a = await (await fetch(`${base}/api/projects/${projectId}/docs/brand-notes`, { method: 'POST' })).json();
      const b = await (await fetch(`${base}/api/projects/${projectId}/docs/brand-notes`, { method: 'POST' })).json();
      assert.equal(a.part, 'notes');
      assert.equal(b.id, a.id);
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('a brand mp3 streams to disk and becomes a document, and an over-cap one is refused with nothing left', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  const tmpFiles = () => (fs.existsSync(attachments.TMP_DIR) ? fs.readdirSync(attachments.TMP_DIR) : []);
  try {
    await withApp(owner, [docsRouter, attachmentsRouter], async base => {
      const body = crypto.randomBytes(300_000);
      const up = await fetch(`${base}/api/projects/${projectId}/docs/upload?title=Theme&kind=brand&part=music`, {
        method: 'POST',
        headers: { 'content-type': 'audio/mpeg', 'x-filename': 'theme.mp3' },
        body: new Uint8Array(body),
      });
      assert.equal(up.status, 200);
      const doc = (await up.json()) as { id: number; kind: string; part: string; bytes: number; media_type: string };
      assert.equal(doc.kind, 'brand');
      assert.equal(doc.part, 'music');
      assert.equal(doc.bytes, body.length);
      assert.equal(doc.media_type, 'audio/mpeg');
      assert.deepEqual(tmpFiles(), []);
      const file = await fetch(`${base}/api/attachments/${docs.get(doc.id)!.attachment_id}`);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), body);

      // Over the media cap: refused before the body is read, no temp file, no row.
      const before = docs.list(projectId).length;
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          `${base}/api/projects/${projectId}/docs/upload?title=Huge&kind=brand&part=footage`,
          {
            method: 'POST',
            headers: {
              'content-type': 'video/quicktime',
              'x-filename': 'huge.mov',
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
      assert.equal(docs.list(projectId).length, before);
      assert.deepEqual(tmpFiles(), []);

      // A non-brand audio upload keeps the small in-memory path and its 25 MB cap (the body parser refuses it).
      const plain = await fetch(`${base}/api/projects/${projectId}/docs/upload?title=Plain`, {
        method: 'POST',
        headers: { 'content-type': 'audio/mpeg', 'x-filename': 'plain.mp3' },
        body: Buffer.alloc(attachments.MAX_BYTES + 1),
      });
      assert.ok(!plain.ok, 'a non-brand audio file keeps the 25 MB cap');
      assert.equal(docs.list(projectId).length, before);
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('a font or wav the browser labels generically is typed by its extension', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    await withApp(owner, [docsRouter, attachmentsRouter], async base => {
      const cases: Array<[string, string, string, string]> = [
        ['Face.ttf', 'application/octet-stream', 'font', 'font/ttf'],
        ['Face2.otf', '', 'font', 'font/otf'],
        ['Voice.wav', 'audio/x-wav', 'voice', 'audio/wav'],
      ];
      for (const [name, declared, part, expected] of cases) {
        const headers: Record<string, string> = { 'x-filename': name };
        if (declared) headers['content-type'] = declared;
        const up = await fetch(`${base}/api/projects/${projectId}/docs/upload?kind=brand&part=${part}`, {
          method: 'POST',
          headers,
          body: Buffer.from('bytes-' + name),
        });
        assert.equal(up.status, 200, name);
        assert.equal((await up.json()).media_type, expected, name);
      }
      const bad = await fetch(`${base}/api/projects/${projectId}/docs/upload`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-filename': 'a.exe' },
        body: Buffer.from('x'),
      });
      assert.equal(bad.status, 400);
    });
  } finally {
    cleanupProject(projectId);
  }
});
