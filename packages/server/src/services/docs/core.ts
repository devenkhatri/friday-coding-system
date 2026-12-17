import fs from 'node:fs';
import { one, many, insert, run as exec } from '../../db.js';
import { nowIso, HttpError, slug as slugify } from '../../util.js';
import * as attachments from '../attachments.js';
import { derivePlan, type DerivedPlan } from '../docPlans.js';
import { DOC_KINDS, type BrandPart, type DocKind } from '@friday/shared';
import { asBrandPart, partFor, docCap, docCapMessage } from '../docsBrand.js';

// A project's documents: specs, designs, data samples, notes - anything a person
// wants agents to read more than once. Each doc is a row here (title, slug,
// one-line description) plus exactly one attachment row owned by ('doc', id)
// holding the current file, so a PDF that is also attached to a task costs one
// blob and neither owner can blank the other.
//
// Docs reach agents by reference. Text anywhere in Friday can say `@doc:<slug>`;
// the surface building the prompt resolves those slugs, stages the files under
// .friday/docs/ in the session's working directory and names them in a prompt
// section - the same shape attachments use. Agents never receive bytes, and the
// prompt stays small however large the document is.
//
// Slugs are the reference key rather than ids because an export lands on another
// Friday where ids mean nothing; a slug written into a task description keeps
// resolving after import.

export const MAX_TITLE = 120;
export const MAX_DESCRIPTION = 200;
export const MAX_SLUG = 60;

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
const TEXT_TYPES = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json']);

export interface DocRow {
  id: number;
  project_id: number;
  slug: string;
  title: string;
  description: string;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  // 'reference' or 'plan' - see DOC_KINDS in @friday/shared. The column is plain
  // TEXT with a default, so it is narrowed on the way out rather than trusted.
  kind: string;
  umbrella_task_id: number | null;
  // The brand-kit part of a brand document; null on every other kind.
  part: string | null;
}

export interface Doc extends Omit<DocRow, 'kind' | 'part'>, DerivedPlan {
  kind: DocKind;
  part: BrandPart | null;
  attachment_id: number | null;
  filename: string;
  media_type: string;
  bytes: number;
  // Text-typed docs can be edited in place; everything else is replaced whole.
  editable: boolean;
}

export function isEditable(mediaType: string): boolean {
  return TEXT_TYPES.has(mediaType);
}

export function asDocKind(raw: unknown): DocKind {
  return DOC_KINDS.includes(raw as DocKind) ? (raw as DocKind) : 'reference';
}

export function fileOf(docId: number): attachments.Attachment | null {
  return attachments.listFor('doc', docId)[0] ?? null;
}

export function withFile(row: DocRow): Doc {
  const f = fileOf(row.id);
  return {
    ...row,
    kind: asDocKind(row.kind),
    part: asBrandPart(row.kind, row.part),
    ...derivePlan(row),
    attachment_id: f?.id ?? null,
    filename: f?.filename ?? '',
    media_type: f?.media_type ?? '',
    bytes: f?.bytes ?? 0,
    editable: f ? isEditable(f.media_type) : false,
  };
}

export function list(projectId: number): Doc[] {
  return many<DocRow>('SELECT * FROM docs WHERE project_id = ? ORDER BY updated_at DESC, id DESC', projectId).map(
    withFile,
  );
}

export function get(id: number): Doc | null {
  const row = one<DocRow>('SELECT * FROM docs WHERE id = ?', id);
  return row ? withFile(row) : null;
}

export function bySlug(projectId: number, slug: string): Doc | null {
  const row = one<DocRow>('SELECT * FROM docs WHERE project_id = ? AND slug = ?', projectId, slug);
  return row ? withFile(row) : null;
}

// ---------- validation ----------

function cleanTitle(raw: unknown): string {
  const t = (typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '').replace(/\s+/g, ' ').trim();
  if (!t) throw new HttpError(400, 'a title is required');
  if (t.length > MAX_TITLE) throw new HttpError(400, `titles are limited to ${MAX_TITLE} characters`);
  return t;
}

// One line, always: it is shown in the picker and read by the agent as "what this is for".
function cleanDescription(raw: unknown): string {
  const d = (typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '').replace(/\s+/g, ' ').trim();
  if (d.length > MAX_DESCRIPTION) throw new HttpError(400, `descriptions are limited to ${MAX_DESCRIPTION} characters`);
  return d;
}

export function slugFor(title: string): string {
  const s = slugify(title, MAX_SLUG).replace(/^-+|-+$/g, '');
  return SLUG_RE.test(s) ? s : 'doc';
}

export function uniqueSlug(projectId: number, base: string, excludeId?: number): string {
  const taken = (s: string) => {
    const row = one<{ id: number }>('SELECT id FROM docs WHERE project_id = ? AND slug = ?', projectId, s);
    return !!row && row.id !== excludeId;
  };
  if (!taken(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = base.slice(0, MAX_SLUG - suffix.length) + suffix;
    if (!taken(candidate)) return candidate;
  }
}

function cleanSlug(projectId: number, raw: unknown, excludeId?: number): string {
  const s = (typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '').trim().toLowerCase();
  if (!SLUG_RE.test(s)) throw new HttpError(400, 'a slug is lowercase letters, digits and dashes, up to 60 characters');
  const row = one<{ id: number }>('SELECT id FROM docs WHERE project_id = ? AND slug = ?', projectId, s);
  if (row && row.id !== excludeId) throw new HttpError(400, `another document already uses @doc:${s}`);
  return s;
}

// ---------- writes ----------

interface DocMeta {
  title: string;
  description?: string;
  filename: string;
  mediaType: string;
  userId: number | null;
  slug?: string;
  kind?: unknown;
  part?: unknown;
}

// Validate everything but the bytes, insert the row, and let `saveFile` attach
// the file. A refused file removes the row again, so nothing is left behind.
function insertWithFile(projectId: number, opts: DocMeta, saveFile: (docId: number) => void): Doc {
  const title = cleanTitle(opts.title);
  const description = cleanDescription(opts.description);
  if (!attachments.isAllowed(opts.mediaType)) {
    throw new HttpError(
      400,
      `${opts.mediaType || 'that file type'} cannot be a document. Markdown, text, CSV, JSON, images, PDFs, fonts, audio and video can.`,
    );
  }
  const kind = asDocKind(opts.kind);
  const part = partFor(kind, opts.part);
  const slug = opts.slug ? cleanSlug(projectId, opts.slug) : uniqueSlug(projectId, slugFor(title));
  const now = nowIso();
  const id = insert('docs', {
    project_id: projectId,
    slug,
    title,
    description,
    kind,
    umbrella_task_id: null,
    part,
    created_by: opts.userId,
    created_at: now,
    updated_at: now,
  });
  try {
    saveFile(id);
  } catch (err) {
    exec('DELETE FROM docs WHERE id = ?', id);
    throw err;
  }
  return get(id)!;
}

export function create(projectId: number, opts: DocMeta & { data: Buffer }): Doc {
  // Check the file before the row exists, so a refused upload leaves nothing behind.
  cleanTitle(opts.title);
  if (!opts.data?.length) throw new HttpError(400, 'the file is empty');
  const kind = asDocKind(opts.kind);
  if (opts.data.length > docCap(kind, opts.mediaType)) throw new HttpError(413, docCapMessage(kind, opts.mediaType));
  return insertWithFile(projectId, opts, id =>
    attachments.save({
      data: opts.data,
      filename: opts.filename,
      mediaType: opts.mediaType,
      ownerKind: 'doc',
      ownerId: id,
      title: null,
      userId: opts.userId,
    }),
  );
}

// The same for a file already on disk (an upload streamed to attachments.TMP_DIR
// while it was hashed), so a brand kit's audio and video never sit in memory.
// The temp file is gone afterwards whether or not the document was made.
export function createFromFile(projectId: number, opts: DocMeta & { tempPath: string; sha256: string }): Doc {
  try {
    const kind = asDocKind(opts.kind);
    if (fs.statSync(opts.tempPath).size > docCap(kind, opts.mediaType)) {
      throw new HttpError(413, docCapMessage(kind, opts.mediaType));
    }
    return insertWithFile(projectId, opts, id =>
      attachments.saveFile(opts.tempPath, opts.sha256, {
        filename: opts.filename,
        mediaType: opts.mediaType,
        ownerKind: 'doc',
        ownerId: id,
        title: null,
        userId: opts.userId,
      }),
    );
  } finally {
    fs.rmSync(opts.tempPath, { force: true });
  }
}

// A note written in the app is a markdown document like any other.
export function createNote(
  projectId: number,
  opts: { title: string; description?: string; content: string; userId: number | null; kind?: unknown; part?: unknown },
): Doc {
  const title = cleanTitle(opts.title);
  const content = String(opts.content ?? '');
  return create(projectId, {
    title,
    description: opts.description,
    data: Buffer.from(content.length ? content : `# ${title}\n`, 'utf8'),
    filename: `${slugFor(title)}.md`,
    mediaType: 'text/markdown',
    userId: opts.userId,
    kind: opts.kind,
    part: opts.part,
  });
}

export function readBytes(doc: Doc): Buffer {
  const f = fileOf(doc.id);
  if (!f) throw new HttpError(404, 'the document has no file');
  return attachments.readBlob(f);
}

// The file's size on disk, without reading it; 0 when there is none.
export function byteSize(doc: Doc): number {
  const f = fileOf(doc.id);
  return f ? attachments.blobBytes(f) : 0;
}

export function readText(doc: Doc): string {
  if (!doc.editable) throw new HttpError(400, 'only text documents can be read as text');
  return readBytes(doc).toString('utf8');
}

function swapFile(doc: Doc, next: { data: Buffer; filename: string; mediaType: string; userId: number | null }): void {
  const old = fileOf(doc.id);
  // Save first: if the new file is refused the old one is still there.
  attachments.save({ ...next, ownerKind: 'doc', ownerId: doc.id, title: null });
  if (old) attachments.remove(old.id);
}

export function update(
  id: number,
  patch: { title?: unknown; description?: unknown; slug?: unknown; content?: unknown; kind?: unknown; part?: unknown },
  userId: number | null,
): Doc {
  const doc = get(id);
  if (!doc) throw new HttpError(404, 'document not found');
  const fields: Record<string, string | null> = {};
  if (patch.title !== undefined) fields.title = cleanTitle(patch.title);
  if (patch.description !== undefined) fields.description = cleanDescription(patch.description);
  if (patch.slug !== undefined) fields.slug = cleanSlug(doc.project_id, patch.slug, id);
  // A reference promoted to a plan keeps its umbrella link (there is none) and
  // an unknown value reads as reference, the same narrowing every read does.
  const kind = patch.kind !== undefined ? asDocKind(patch.kind) : doc.kind;
  if (patch.kind !== undefined) fields.kind = kind;
  // A part rides on brand documents only; leaving brand clears it.
  const part = partFor(kind, patch.part, doc.part);
  if (part !== doc.part) fields.part = part;
  if (patch.content !== undefined) {
    if (!doc.editable) throw new HttpError(400, 'only text documents can be edited in place; replace the file instead');
    swapFile(doc, {
      data: Buffer.from(typeof patch.content === 'string' ? patch.content : '', 'utf8'),
      filename: doc.filename,
      mediaType: doc.media_type,
      userId,
    });
  }
  const sets = Object.keys(fields);
  exec(
    `UPDATE docs SET ${[...sets.map(k => `${k} = ?`), 'updated_at = ?'].join(', ')} WHERE id = ?`,
    ...sets.map(k => fields[k]),
    nowIso(),
    id,
  );
  return get(id)!;
}

export function replaceFile(
  id: number,
  next: { data: Buffer; filename: string; mediaType: string; userId: number | null },
): Doc {
  const doc = get(id);
  if (!doc) throw new HttpError(404, 'document not found');
  if (!next.data?.length) throw new HttpError(400, 'the file is empty');
  swapFile(doc, next);
  exec('UPDATE docs SET updated_at = ? WHERE id = ?', nowIso(), id);
  return get(id)!;
}

// The one place docs.umbrella_task_id is written: the batch route sets it in the
// same transaction that creates the umbrella, so a plan can never end up with
// two rival parents. Deleting the umbrella clears it again through the column's
// own ON DELETE SET NULL (db/migrations.ts, 0048), the same rule tasks.parent_id
// already follows.
export function setUmbrella(id: number, umbrellaTaskId: number | null): void {
  exec('UPDATE docs SET umbrella_task_id = ? WHERE id = ?', umbrellaTaskId, id);
}

// A document that must belong to this project, for the routes that reach one by
// project and id rather than by id alone.
export function forProjectOrThrow(id: number, projectId: number): Doc {
  const doc = get(id);
  if (!doc || doc.project_id !== projectId) throw new HttpError(404, 'document not found in this project');
  return doc;
}

export function remove(id: number): void {
  for (const f of attachments.listFor('doc', id)) attachments.remove(f.id);
  exec('DELETE FROM docs WHERE id = ?', id);
}

// Projects cascade their docs rows away on delete; the attachment rows are owned
// by kind and id rather than by foreign key, so they need clearing by hand.
export function removeAllForProject(projectId: number): void {
  for (const row of many<{ id: number }>('SELECT id FROM docs WHERE project_id = ?', projectId)) remove(row.id);
}
