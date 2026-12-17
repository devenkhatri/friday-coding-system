import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { one, many, insert, run as exec } from '../db.js';
import { DATA_DIR } from '../env.js';
import { nowIso, HttpError } from '../util.js';
import type { Attachment as SharedAttachment } from '@friday/shared';

// Files that belong to a task, a whiteboard, or a ticket still being drafted.
//
// Content-addressed: the blob lives at attachments/<first two of the hash>/<hash>
// and the row is the thing that gets owned, named and deleted. Two tickets holding
// the same screenshot cost one copy, and removing one of them cannot blank the
// other - the blob only goes when the last row referencing it does.
//
// Agents never receive bytes. A file is staged as a real path inside the session's
// working directory and named in the prompt, so Claude's own Read tool opens it -
// which is what already works best for images and PDFs, and costs no protocol of
// our own.

export const ATTACHMENTS_DIR = path.join(DATA_DIR, 'attachments');

export const MAX_BYTES = 25 * 1024 * 1024;

// Audio and video (a brand kit's footage, voice and music; a rendered cut) are
// allowed far more room than documents and images (docs/video-plan.md).
export const MAX_MEDIA_BYTES = 500 * 1024 * 1024;

export function isMedia(mediaType: string): boolean {
  return mediaType.startsWith('audio/') || mediaType.startsWith('video/');
}

// The one place the size cap is decided (`mediaAllowed` is false where audio and
// video get no special treatment, so they keep the small cap), so every entry point (an upload, a
// document create) agrees on it.
export function capFor(mediaType: string, mediaAllowed = true): number {
  return mediaAllowed && isMedia(mediaType) ? MAX_MEDIA_BYTES : MAX_BYTES;
}

export function capMessage(mediaType: string, mediaAllowed = true): string {
  const media = mediaAllowed && isMedia(mediaType);
  return `${media ? 'audio and video' : 'files'} are limited to ${Math.round(capFor(mediaType, mediaAllowed) / 1024 / 1024)} MB`;
}

// What a person is told when a file that is not audio or video in a brand kit is
// over the small cap: the one place both numbers are spelled out together.
export function uploadLimitMessage(): string {
  return `${capMessage('', false)}; audio and video in a brand kit can be up to ${Math.round(MAX_MEDIA_BYTES / 1024 / 1024)} MB`;
}

// Where an upload being streamed waits until its hash is known.
export const TMP_DIR = path.join(ATTACHMENTS_DIR, 'tmp');

// Deliberately short. These are things an agent reads: pictures of a bug, a spec,
// a log, plus a brand kit's fonts, vectors, audio and footage. Anything executable has no business arriving this way.
const ALLOWED: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'application/json': '.json',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'image/svg+xml': '.svg',
  'font/ttf': '.ttf',
  'font/otf': '.otf',
  'font/woff2': '.woff2',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/mp4': '.m4a',
};

export type OwnerKind = 'task' | 'plan_session' | 'doc' | 'bucket';

// Same shape as @friday/shared's Attachment, except the evidence-only fields
// are required (if nullable) rather than optional: this service always reads
// full DB rows, which carry every column, unlike the lighter API payloads the
// shared type also has to fit. `kind` is narrowed there too, to the same
// 'input' | 'evidence' union `save()` below actually writes.
export interface Attachment extends SharedAttachment {
  // Evidence only: where it came from. Null on files a person attached and on
  // evidence recorded before these existed.
  run_id: number | null;
  stage_id: string | null;
  round: number | null;
  set_id: number | null;
  // Input only: when it went out with a message (null while it is still staged
  // for the next one) and the run message that carried it, if one did.
  sent_at: string | null;
  message_id: number | null;
}

export function isAllowed(mediaType: string): boolean {
  return Object.prototype.hasOwnProperty.call(ALLOWED, mediaType);
}

// Browsers do not agree on a file's type: Chromium reports nothing for a .ttf or
// .otf on some systems, and Windows registry aliases turn up as
// application/x-font-ttf or audio/x-wav. When the declared type is missing or is
// not one we list, the file's extension names the type instead. A declared type
// that is listed always wins.
const EXTENSION_TYPES: Record<string, string> = {
  ...Object.fromEntries(Object.entries(ALLOWED).map(([type, ext]) => [ext, type])),
  '.jpeg': 'image/jpeg',
  '.markdown': 'text/markdown',
};

export function resolveMediaType(declared: string, filename: string): string {
  if (isAllowed(declared)) return declared;
  const generic =
    declared === '' ||
    declared === 'application/octet-stream' ||
    /^(application\/(x-)?font|font\/|audio\/|video\/)/.test(declared);
  if (!generic) return declared;
  return EXTENSION_TYPES[path.extname(filename).toLowerCase()] ?? declared;
}

export function allowedTypes(): string[] {
  return Object.keys(ALLOWED);
}

function blobPath(sha: string, mediaType: string): string {
  return path.join(ATTACHMENTS_DIR, sha.slice(0, 2), sha + (ALLOWED[mediaType] ?? ''));
}

// Filenames arrive from a browser and end up on disk and in prompts, so strip
// anything that could climb out of a directory or confuse a shell.
function safeName(name: string, mediaType: string): string {
  const flat = path
    .basename(String(name ?? '').replace(/[\\/]/g, '_'))
    .replace(/[^\w.\- ]+/g, '_')
    // Separators are already gone, so ".." cannot traverse - but a name that still
    // reads as a traversal attempt is confusing in a prompt and in a directory
    // listing, so collapse runs of dots and never lead with one.
    .replace(/\.{2,}/g, '.')
    .replace(/^[.\s_]+/, '')
    .trim();
  const capped = flat.slice(0, 120) || `file${ALLOWED[mediaType] ?? ''}`;
  return /\.[A-Za-z0-9]{1,8}$/.test(capped) ? capped : capped + (ALLOWED[mediaType] ?? '');
}

interface SaveMeta {
  filename: string;
  mediaType: string;
  ownerKind: OwnerKind;
  ownerId?: number;
  bucket?: string | null;
  kind?: 'input' | 'evidence';
  title?: string | null;
  userId: number | null;
  runId?: number | null;
  stageId?: string | null;
  round?: number | null;
  setId?: number | null;
}

function checkType(mediaType: string): void {
  if (!isAllowed(mediaType)) {
    throw new HttpError(
      400,
      `${mediaType || 'that file type'} cannot be attached. Images, PDFs, text, fonts, audio and video files can.`,
    );
  }
}

function insertRow(sha: string, bytes: number, opts: SaveMeta): Attachment {
  const id = insert('attachments', {
    owner_kind: opts.ownerKind,
    owner_id: opts.ownerId ?? 0,
    bucket: opts.bucket ?? null,
    kind: opts.kind ?? 'input',
    sha256: sha,
    filename: safeName(opts.filename, opts.mediaType),
    media_type: opts.mediaType,
    bytes,
    title: opts.title ?? null,
    created_by: opts.userId,
    created_at: nowIso(),
    run_id: opts.runId ?? null,
    stage_id: opts.stageId ?? null,
    round: opts.round ?? null,
    set_id: opts.setId ?? null,
  });
  return one<Attachment>('SELECT * FROM attachments WHERE id = ?', id)!;
}

export function save(opts: SaveMeta & { data: Buffer }): Attachment {
  if (!opts.data?.length) throw new HttpError(400, 'the file is empty');
  if (opts.data.length > capFor(opts.mediaType)) throw new HttpError(413, capMessage(opts.mediaType));
  checkType(opts.mediaType);

  const sha = crypto.createHash('sha256').update(opts.data).digest('hex');
  const target = blobPath(sha, opts.mediaType);
  if (!fs.existsSync(target)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, opts.data);
  }
  return insertRow(sha, opts.data.length, opts);
}

// The same, for a file already on disk (an upload streamed to TMP_DIR while it
// was hashed). The temp file is moved into the content-addressed place, or
// deleted when that blob already exists; it is gone either way, and also when
// the file is refused, in which case no row is written.
export function saveFile(tempPath: string, sha256: string, meta: SaveMeta): Attachment {
  try {
    const bytes = fs.statSync(tempPath).size;
    if (!bytes) throw new HttpError(400, 'the file is empty');
    if (bytes > capFor(meta.mediaType)) throw new HttpError(413, capMessage(meta.mediaType));
    checkType(meta.mediaType);
    const target = blobPath(sha256, meta.mediaType);
    if (!fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try {
        fs.renameSync(tempPath, target);
      } catch {
        // A different volume cannot be renamed across.
        fs.copyFileSync(tempPath, target);
      }
    }
    return insertRow(sha256, bytes, meta);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

export function listFor(
  ownerKind: OwnerKind,
  ownerId: number,
  kind?: 'input' | 'evidence',
  // pendingOnly: just the files still staged for the next message, which is what
  // an attach row is for. Everything else - the prompt an agent reads, the Spec
  // tab, an export - wants every file the owner has ever had.
  opts: { pendingOnly?: boolean } = {},
): Attachment[] {
  const where = ['owner_kind = ?', 'owner_id = ?'];
  const params: (string | number)[] = [ownerKind, ownerId];
  if (kind) {
    where.push('kind = ?');
    params.push(kind);
  }
  if (opts.pendingOnly) where.push('sent_at IS NULL');
  return many<Attachment>(`SELECT * FROM attachments WHERE ${where.join(' AND ')} ORDER BY id`, ...params);
}

// Everything still staged against an owner has now been said: it went out with
// the message being sent right now, so the box stops offering it as part of the
// next one. messageId names the run message that carried it when the message
// reached a live run, and is null when what was said became something else - a
// task update, a follow-up, an answer, a note - which the thread already shows
// in its own place.
export function markSent(ownerKind: OwnerKind, ownerId: number, messageId: number | null = null): number {
  const res = exec(
    `UPDATE attachments SET sent_at = ?, message_id = ?
      WHERE owner_kind = ? AND owner_id = ? AND kind = 'input' AND sent_at IS NULL`,
    nowIso(),
    messageId,
    ownerKind,
    ownerId,
  );
  return Number(res.changes);
}

// The same, for exactly the files one message carried - a stage's box names the
// ones it sent, and anything staged after it pressed Send stays offered.
export function markSentIds(ids: number[], messageId: number | null = null): number {
  if (!ids.length) return 0;
  const res = exec(
    `UPDATE attachments SET sent_at = ?, message_id = ?
      WHERE id IN (${ids.map(() => '?').join(', ')}) AND kind = 'input' AND sent_at IS NULL`,
    nowIso(),
    messageId,
    ...ids,
  );
  return Number(res.changes);
}

export function listBucket(bucket: string): Attachment[] {
  return many<Attachment>(`SELECT * FROM attachments WHERE owner_kind = 'bucket' AND bucket = ? ORDER BY id`, bucket);
}

// Hand everything uploaded against a pre-creation token to the thing that now
// exists. Called when the new-task form's Create is pressed.
export function adopt(bucket: string, ownerKind: OwnerKind, ownerId: number): number {
  if (!bucket) return 0;
  const res = exec(
    `UPDATE attachments SET owner_kind = ?, owner_id = ?, bucket = NULL WHERE owner_kind = 'bucket' AND bucket = ?`,
    ownerKind,
    ownerId,
    bucket,
  );
  return Number(res.changes);
}

export function get(id: number): Attachment | null {
  return one<Attachment>('SELECT * FROM attachments WHERE id = ?', id);
}

export function blobBytes(a: Attachment): number {
  try {
    return fs.statSync(blobPath(a.sha256, a.media_type)).size;
  } catch {
    return 0;
  }
}

// Where the blob lives on disk, for a caller that copies or streams it rather
// than reading it whole (a generated video, services/media/). May not exist.
export function blobFile(a: Pick<Attachment, 'sha256' | 'media_type'>): string {
  return blobPath(a.sha256, a.media_type);
}

export function readBlob(a: Attachment): Buffer {
  const p = blobPath(a.sha256, a.media_type);
  if (!fs.existsSync(p)) throw new HttpError(404, 'the file is no longer on disk');
  return fs.readFileSync(p);
}

// The blob outlives the row only while another row still points at it, which is
// what makes deduplication safe to delete from.
export function remove(id: number): void {
  const a = get(id);
  if (!a) return;
  exec('DELETE FROM attachments WHERE id = ?', id);
  const stillUsed = one<{ c: number }>('SELECT COUNT(*) c FROM attachments WHERE sha256 = ?', a.sha256)!.c;
  if (!stillUsed) {
    try {
      fs.rmSync(blobPath(a.sha256, a.media_type), { force: true });
    } catch {
      /* the row is gone either way */
    }
  }
}

// Put the files somewhere an agent can open them, and describe them for the
// prompt. Names are made unique per directory so two files called screenshot.png
// do not collide; the returned lines are what the agent is told.
//
// `only` narrows the lines, never the copying: a message mid-run names just the
// files it carried, but staging the owner's whole list in the same order gives
// every file the same name the stage's brief already told the agent, so one
// staged later cannot overwrite a namesake it was shown earlier.
export function stage(attachments: Attachment[], dir: string, only?: ReadonlySet<number>): string[] {
  if (!attachments.length) return [];
  fs.mkdirSync(dir, { recursive: true });
  const used = new Set<string>();
  const lines: string[] = [];
  for (const a of attachments) {
    let name = a.filename;
    for (let n = 2; used.has(name.toLowerCase()); n++) {
      const ext = path.extname(a.filename);
      name = `${path.basename(a.filename, ext)}-${n}${ext}`;
    }
    used.add(name.toLowerCase());
    const dest = path.join(dir, name);
    try {
      fs.copyFileSync(blobPath(a.sha256, a.media_type), dest);
      if (!only || only.has(a.id)) lines.push(`- ${dest}${a.title ? ` - ${a.title}` : ''} (${a.media_type})`);
    } catch {
      // A missing blob must not take the whole turn down; the agent simply is not
      // told about a file it could not have opened anyway.
    }
  }
  return lines;
}

// The prompt section for staged files, or '' when there are none.
export function promptSection(lines: string[]): string {
  if (!lines.length) return '';
  return [
    '## Attached files',
    'These were attached to this request. Open them with the Read tool - it handles images and PDFs.',
    ...lines,
  ].join('\n');
}
