import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from '../util.js';
import * as attachments from './attachments.js';
import { BRAND_PARTS, type BrandPart, type DocKind } from '@friday/shared';
import { asDocKind, create, list, readBytes, type Doc } from './docs/core.js';

// The brand kit: a project's brand documents (kind 'brand'), each one file with
// a part saying what it is for. Split out of docs.ts, which is at the size
// limit, and re-exported from there so callers keep saying docs.brandKit().
// See docs/video-plan.md, Sub-project 1.

export const BRAND_NOTES_TEMPLATE = `# Brand notes

## Colours
One \`name: #hex\` per line. The first colour is the primary.
primary: #000000
background: #ffffff
accent: #0066ff

## Typography
Each is a font name, matched to a font file uploaded to this kit.
Display: (font name)
Body: (font name)

## Voice and tone
How the brand sounds: formal or casual, what it never says.

## Taglines
- (one per line)

## Logo usage
Which logo or wordmark goes where, clear space, minimum size, what to never do to it.

## Motion
- Pace: (slow, measured, fast)
- Transitions: (which are allowed)
- What never moves: (logo, legal text)

## Do and don't
- Do: (one line each)
- Don't: (one line each)
`;

// A part only means something on a brand document, where an unknown value
// reads as 'other'; on every other kind it is null whatever the column says.
export function asBrandPart(kind: unknown, raw: unknown): BrandPart | null {
  if (asDocKind(kind) !== 'brand') return null;
  return BRAND_PARTS.includes(raw as BrandPart) ? (raw as BrandPart) : 'other';
}

// The part rule on create and on patch: a brand document with no part reads as
// 'other' (or keeps the one it has), a non-brand document with a part is
// refused, and a document that stops being a brand document loses its part.
export function partFor(kind: DocKind, raw: unknown, current: BrandPart | null = null): BrandPart | null {
  const absent = raw === undefined || raw === null || raw === '';
  if (kind !== 'brand') {
    if (!absent) throw new HttpError(400, 'a part can only be set on a brand document');
    return null;
  }
  if (absent) return current ?? 'other';
  if (!BRAND_PARTS.includes(raw as BrandPart)) {
    throw new HttpError(400, `a part is one of ${BRAND_PARTS.join(', ')}`);
  }
  return raw as BrandPart;
}

// The brand-only rule, stated once: audio and video get the media cap only on a
// brand document; on any other kind they keep the small document cap.
export function docCap(kind: DocKind, mediaType: string): number {
  return attachments.capFor(mediaType, kind === 'brand');
}

export function docCapMessage(kind: DocKind, mediaType: string): string {
  return attachments.capMessage(mediaType, kind === 'brand');
}

// The brand documents ordered by part (in BRAND_PARTS order) then title.
export function brandKit(projectId: number): Doc[] {
  const rank = (d: Doc) => BRAND_PARTS.indexOf(d.part ?? 'other');
  return list(projectId)
    .filter(d => d.kind === 'brand')
    .sort(
      (a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }) || a.id - b.id,
    );
}

// The notes document, or null when the kit has none yet.
export function brandNotes(projectId: number): Doc | null {
  return brandKit(projectId).find(d => d.part === 'notes') ?? null;
}

// At most one notes document per project: the existing one is returned as is.
export function createBrandNotes(projectId: number, userId: number | null): Doc {
  const existing = brandNotes(projectId);
  if (existing) return existing;
  return create(projectId, {
    title: 'Brand notes',
    description: 'Colours, typography, voice and motion rules for this brand',
    data: Buffer.from(BRAND_NOTES_TEMPLATE, 'utf8'),
    filename: 'brand-notes.md',
    mediaType: 'text/markdown',
    userId,
    kind: 'brand',
    part: 'notes',
  });
}

// Where each brand file goes under <dir> - <dir>/<part>/<filename>, a second
// file of one part with the same name under its slug - and the line that
// describes it. Writes nothing, so a prompt can name the files stageBrandKit()
// already copied without copying them again.
export function brandKitLayout(projectId: number, dir: string): { doc: Doc; dest: string; line: string }[] {
  const out: { doc: Doc; dest: string; line: string }[] = [];
  const used = new Set<string>();
  for (const doc of brandKit(projectId)) {
    const part = doc.part ?? 'other';
    let dest = path.join(dir, part, doc.filename);
    if (used.has(dest)) dest = path.join(dir, part, `${doc.slug}-${doc.filename}`);
    used.add(dest);
    const about = doc.description ? `${doc.title} - ${doc.description}` : doc.title;
    out.push({ doc, dest, line: `- ${part}: ${dest} - ${about} (${doc.media_type})` });
  }
  return out;
}

// Copy each brand file to its place in brandKitLayout() and describe it, one line each.
export function stageBrandKit(projectId: number, dir: string): string[] {
  const lines: string[] = [];
  for (const { doc, dest, line } of brandKitLayout(projectId, dir)) {
    try {
      const bytes = readBytes(doc);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, bytes);
    } catch {
      // A missing blob must not take the run down; the agent is simply not told about it.
      continue;
    }
    lines.push(line);
  }
  return lines;
}

// The "Brand kit" prompt section: the notes in full, then the files.
export function brandPromptSection(lines: string[], notesText: string): string {
  const notes = notesText.trim();
  if (!lines.length && !notes) return '';
  return [
    '## Brand kit',
    'This project has a brand kit. Follow it; never invent a brand asset that is not in it.',
    ...(notes ? ['', '### Brand notes', notes] : []),
    ...(lines.length ? ['', '### Brand files', ...lines] : []),
  ].join('\n');
}
