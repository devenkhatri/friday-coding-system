import { test, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { run as exec } from '../db.js';
import { makeProject as makeProjectFixture } from '../test/fixtures.js';
import * as attachments from './attachments.js';
import * as docs from './docs.js';

// Docs are what people reference from task text, so the two things worth pinning
// are that a reference resolves to exactly the file the person meant (slugs are
// unique, stable and the staged file carries the same name) and that editing a
// note never loses a blob another owner still needs.

const made: string[] = [];
const tmpdir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-docs-'));
  made.push(d);
  return d;
};
const projects: number[] = [];

function makeProject(): number {
  const id = makeProjectFixture().id;
  projects.push(id);
  return id;
}

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  for (const id of projects.splice(0)) {
    docs.removeAllForProject(id);
    exec('DELETE FROM projects WHERE id = ?', id);
  }
});

test('a note gets its slug from the title and a second note with the same title gets a suffix', () => {
  const projectId = makeProject();
  const a = docs.createNote(projectId, {
    title: '  API   Spec ',
    description: 'What the API returns',
    content: '# API\nGET /things',
    userId: 1,
  });
  assert.equal(a.title, 'API Spec');
  assert.equal(a.slug, 'api-spec');
  assert.equal(a.media_type, 'text/markdown');
  assert.equal(a.editable, true);
  assert.equal(docs.readText(a), '# API\nGET /things');

  const b = docs.createNote(projectId, { title: 'API Spec', content: '', userId: 1 });
  assert.equal(b.slug, 'api-spec-2');
  // An empty note still opens to something rather than a blank file.
  assert.equal(docs.readText(b), '# API Spec\n');
  assert.deepEqual(
    docs
      .list(projectId)
      .map(d => d.slug)
      .sort(),
    ['api-spec', 'api-spec-2'],
  );
});

test('findRefs returns distinct slugs in first-mention order and ignores npm scopes', () => {
  const refs = docs.findRefs(
    'Follow @doc:api-spec and @doc:brand-kit, then @doc:api-spec again. Not @friday/web, not @doc: alone, not @Doc:Upper.',
  );
  assert.deepEqual(refs, ['api-spec', 'brand-kit']);
  assert.deepEqual(docs.findRefs(null), []);
});

test('resolve drops unknown slugs and dedupes across texts', () => {
  const projectId = makeProject();
  const a = docs.createNote(projectId, { title: 'Alpha', content: 'a', userId: 1 });
  const b = docs.createNote(projectId, { title: 'Beta', content: 'b', userId: 1 });
  const other = makeProject();
  docs.createNote(other, { title: 'Gamma', content: 'g', userId: 1 });

  const found = docs.resolve(projectId, ['see @doc:beta and @doc:gamma', null, 'plus @doc:alpha and @doc:beta']);
  assert.deepEqual(
    found.map(d => d.id),
    [b.id, a.id],
    'in first-mention order, gamma belongs to another project',
  );
});

test('stage writes each file under its slug and describes it for the prompt', () => {
  const projectId = makeProject();
  const doc = docs.create(projectId, {
    title: 'Sample rows',
    description: 'Ten real rows from production',
    data: Buffer.from('id,name\n1,a\n'),
    filename: 'export (final).csv',
    mediaType: 'text/csv',
    userId: 1,
  });
  const dir = path.join(tmpdir(), '.friday', 'docs');
  const lines = docs.stage([doc], dir);

  const dest = path.join(dir, 'sample-rows.csv');
  assert.equal(fs.readFileSync(dest, 'utf8'), 'id,name\n1,a\n');
  assert.equal(lines.length, 1);
  assert.ok(
    lines[0].startsWith(`- @doc:sample-rows: ${dest} - Sample rows - Ten real rows from production (text/csv)`),
    lines[0],
  );

  const section = docs.promptSection(lines);
  assert.ok(section.startsWith('## Referenced documents\n'));
  assert.ok(section.includes(lines[0]));
  assert.equal(docs.promptSection([]), '');
  assert.deepEqual(docs.stage([], dir), []);
});

test('editing a note replaces its blob and leaves a blob another owner shares alone', () => {
  const projectId = makeProject();
  const note = docs.createNote(projectId, { title: 'Shared', content: 'v1', userId: 1 });
  // The same bytes attached elsewhere: one blob, two rows.
  const bucket = crypto.randomUUID();
  const twin = attachments.save({
    data: Buffer.from('v1'),
    filename: 'shared.md',
    mediaType: 'text/markdown',
    ownerKind: 'bucket',
    bucket,
    userId: 1,
  });
  assert.equal(twin.sha256, attachments.get(note.attachment_id!)!.sha256);

  const edited = docs.update(note.id, { content: 'v2' }, 1);
  assert.equal(docs.readText(edited), 'v2');
  assert.notEqual(edited.attachment_id, note.attachment_id);
  assert.equal(attachments.listFor('doc', note.id).length, 1, 'exactly one file per doc');
  assert.equal(attachments.readBlob(attachments.get(twin.id)!).toString(), 'v1', 'the twin still opens');
  assert.equal(attachments.get(note.attachment_id!), null, 'the old row is gone');
  attachments.remove(twin.id);
});

test('a slug can be renamed, but not onto another document and not to something unreadable', () => {
  const projectId = makeProject();
  const a = docs.createNote(projectId, { title: 'One', content: '1', userId: 1 });
  const b = docs.createNote(projectId, { title: 'Two', content: '2', userId: 1 });
  assert.throws(() => docs.update(a.id, { slug: b.slug }, 1), /already uses @doc:two/);
  assert.throws(() => docs.update(a.id, { slug: 'Not A Slug' }, 1), /lowercase letters, digits and dashes/);
  const renamed = docs.update(a.id, { slug: 'first-doc', title: 'First', description: '  two\nlines  ' }, 1);
  assert.equal(renamed.slug, 'first-doc');
  assert.equal(renamed.title, 'First');
  assert.equal(renamed.description, 'two lines', 'descriptions are one line');
  assert.equal(docs.bySlug(projectId, 'one'), null);
  assert.equal(docs.bySlug(projectId, 'first-doc')!.id, a.id);
});

test('a refused file leaves no row behind and a binary doc is replaced, not edited', () => {
  const projectId = makeProject();
  assert.throws(
    () =>
      docs.create(projectId, {
        title: 'Tool',
        data: Buffer.from('MZ'),
        filename: 'x.exe',
        mediaType: 'application/x-msdownload',
        userId: 1,
      }),
    /cannot be a document/,
  );
  assert.throws(
    () =>
      docs.create(projectId, {
        title: 'Empty',
        data: Buffer.alloc(0),
        filename: 'e.txt',
        mediaType: 'text/plain',
        userId: 1,
      }),
    /empty/,
  );
  assert.throws(
    () =>
      docs.create(projectId, {
        title: '   ',
        data: Buffer.from('x'),
        filename: 'e.txt',
        mediaType: 'text/plain',
        userId: 1,
      }),
    /title is required/,
  );
  assert.equal(docs.list(projectId).length, 0);

  const png = docs.create(projectId, {
    title: 'Mock',
    data: Buffer.from('fake-png'),
    filename: 'mock.png',
    mediaType: 'image/png',
    userId: 1,
  });
  assert.equal(png.editable, false);
  assert.throws(() => docs.update(png.id, { content: 'text' }, 1), /replace the file instead/);
  assert.throws(() => docs.readText(png), /only text documents/);

  const replaced = docs.replaceFile(png.id, {
    data: Buffer.from('%PDF-1.4'),
    filename: 'mock-v2.pdf',
    mediaType: 'application/pdf',
    userId: 1,
  });
  assert.equal(replaced.media_type, 'application/pdf');
  assert.equal(replaced.filename, 'mock-v2.pdf');
  assert.equal(docs.readBytes(replaced).toString(), '%PDF-1.4');
  assert.equal(attachments.listFor('doc', png.id).length, 1);
});

test('remove deletes the row and its file, and a project delete clears all of them', () => {
  const projectId = makeProject();
  const a = docs.createNote(projectId, { title: 'A', content: 'a', userId: 1 });
  const b = docs.createNote(projectId, { title: 'B', content: 'b', userId: 1 });
  docs.remove(a.id);
  assert.equal(docs.get(a.id), null);
  assert.deepEqual(attachments.listFor('doc', a.id), []);

  docs.removeAllForProject(projectId);
  assert.equal(docs.get(b.id), null);
  assert.deepEqual(attachments.listFor('doc', b.id), []);
});
