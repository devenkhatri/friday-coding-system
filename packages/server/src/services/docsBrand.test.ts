import { test, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run as exec } from '../db.js';
import { makeProject } from '../test/fixtures.js';
import * as attachments from './attachments.js';
import * as docs from './docs.js';

const made: string[] = [];
const projects: number[] = [];

function project(): number {
  const id = makeProject().id;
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

function upload(projectId: number, title: string, part: unknown, filename = `${title}.png`, description = '') {
  return docs.create(projectId, {
    title,
    description,
    data: Buffer.from(`bytes of ${title}`),
    filename,
    mediaType: 'image/png',
    userId: null,
    kind: 'brand',
    part,
  });
}

test('a brand document needs a part (default other) and any other kind refuses one', () => {
  const projectId = project();
  assert.equal(upload(projectId, 'Logo', 'logo').part, 'logo');
  assert.equal(upload(projectId, 'Mystery', undefined).part, 'other');
  assert.throws(() => upload(projectId, 'Bad', 'nonsense'), /a part is one of/);
  assert.throws(
    () =>
      docs.create(projectId, {
        title: 'Ref',
        data: Buffer.from('x'),
        filename: 'r.md',
        mediaType: 'text/markdown',
        userId: null,
        kind: 'reference',
        part: 'logo',
      }),
    /only be set on a brand document/,
  );
  const ref = docs.createNote(projectId, { title: 'Ref', content: 'x', userId: null });
  assert.equal(ref.part, null);
});

test('patching part follows the same rule and leaving brand clears it', () => {
  const projectId = project();
  const logo = upload(projectId, 'Logo', 'logo');
  assert.equal(docs.update(logo.id, { part: 'wordmark' }, null).part, 'wordmark');
  assert.equal(docs.update(logo.id, { title: 'Logo 2' }, null).part, 'wordmark', 'untouched');
  assert.throws(() => docs.update(logo.id, { part: 'bogus' }, null), /a part is one of/);

  const ref = docs.createNote(projectId, { title: 'Ref', content: 'x', userId: null });
  assert.throws(() => docs.update(ref.id, { part: 'logo' }, null), /only be set on a brand document/);
  assert.equal(docs.update(ref.id, { kind: 'brand' }, null).part, 'other');
  assert.equal(docs.update(ref.id, { kind: 'brand', part: 'notes' }, null).part, 'notes');

  const left = docs.update(logo.id, { kind: 'reference' }, null);
  assert.equal(left.kind, 'reference');
  assert.equal(left.part, null);
  assert.equal(docs.get(logo.id)!.part, null);
});

test('brand notes are created once from the template and returned again', () => {
  const projectId = project();
  assert.equal(docs.brandNotes(projectId), null);
  const first = docs.createBrandNotes(projectId, null);
  assert.equal(first.kind, 'brand');
  assert.equal(first.part, 'notes');
  assert.equal(docs.readText(first), docs.BRAND_NOTES_TEMPLATE);
  for (const h of ['Colours', 'Typography', 'Voice and tone', 'Taglines', 'Logo usage', 'Motion', "Do and don't"]) {
    assert.ok(docs.BRAND_NOTES_TEMPLATE.includes(`## ${h}`), h);
  }
  const second = docs.createBrandNotes(projectId, null);
  assert.equal(second.id, first.id);
  assert.equal(docs.list(projectId).length, 1);
});

test('brandKit lists brand documents by part then title and skips other kinds', () => {
  const projectId = project();
  upload(projectId, 'Zeta', 'logo');
  upload(projectId, 'alpha', 'logo');
  upload(projectId, 'Serif', 'font', 'serif.png');
  docs.createBrandNotes(projectId, null);
  docs.createNote(projectId, { title: 'Reference', content: 'x', userId: null });
  assert.deepEqual(
    docs.brandKit(projectId).map(d => `${d.part}:${d.title}`),
    ['notes:Brand notes', 'logo:alpha', 'logo:Zeta', 'font:Serif'],
  );
});

test('stageBrandKit copies each file under its part and returns one line per file', () => {
  const projectId = project();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-brand-'));
  made.push(dir);
  upload(projectId, 'Logo', 'logo', 'logo.png', 'Primary mark');
  upload(projectId, 'Logo dark', 'logo', 'logo.png');
  docs.createBrandNotes(projectId, null);
  const lines = docs.stageBrandKit(projectId, dir);
  assert.equal(lines.length, 3);
  assert.equal(fs.readFileSync(path.join(dir, 'logo', 'logo.png'), 'utf8'), 'bytes of Logo');
  assert.equal(fs.readFileSync(path.join(dir, 'logo', 'logo-dark-logo.png'), 'utf8'), 'bytes of Logo dark');
  assert.ok(fs.existsSync(path.join(dir, 'notes', 'brand-notes.md')));
  assert.ok(lines[0].startsWith(`- notes: ${path.join(dir, 'notes', 'brand-notes.md')} - Brand notes`));
  assert.ok(lines[1].includes(`- logo: ${path.join(dir, 'logo', 'logo.png')} - Logo - Primary mark (image/png)`));
});

test('brandPromptSection inlines the notes and lists the files, or is empty', () => {
  assert.equal(docs.brandPromptSection([], '  '), '');
  const section = docs.brandPromptSection(['- logo: /x/logo.png - Logo (image/png)'], '# Notes\nprimary: #fff');
  assert.ok(section.startsWith('## Brand kit'));
  assert.ok(section.includes('# Notes\nprimary: #fff'));
  assert.ok(section.includes('- logo: /x/logo.png'));
  assert.ok(section.indexOf('primary: #fff') < section.indexOf('/x/logo.png'));
});

test('brand audio and video get the media cap, everything else the document cap', () => {
  assert.equal(docs.docCap('brand', 'audio/mpeg'), attachments.MAX_MEDIA_BYTES);
  assert.equal(docs.docCap('brand', 'video/mp4'), attachments.MAX_MEDIA_BYTES);
  assert.equal(docs.docCap('brand', 'image/png'), attachments.MAX_BYTES);
  assert.equal(docs.docCap('reference', 'video/mp4'), attachments.MAX_BYTES);
  const projectId = project();
  const big = Buffer.alloc(attachments.MAX_BYTES + 1);
  assert.throws(
    () => docs.create(projectId, { title: 'Big', data: big, filename: 'b.mp4', mediaType: 'video/mp4', userId: null }),
    /limited to 25 MB/,
  );
});
