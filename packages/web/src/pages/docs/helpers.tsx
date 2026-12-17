import { File, FileText, Film, ImageIcon, Music, Type } from 'lucide-react';
import { ATTACHMENT_ACCEPT } from '../../components/Attachments';
import { api, type BrandPart, type Doc, type DocBreakdownResult, type DocKind } from '../../api';

// Shared network calls and small pure helpers for the Docs page, split out of
// the old single-file Docs.tsx (docs/workflow-simplification-plan.md, Phase 4,
// step 12) so the page shell, the list and the pane can each stay under the
// 400-line rule.

export const MAX_MB = 25;

// What the Docs file pickers offer: the task-attachment types plus the brand
// kit's SVG, fonts, audio and video.
export const DOC_ACCEPT = [
  ATTACHMENT_ACCEPT,
  'image/svg+xml,.svg',
  '.ttf,.otf,.woff2',
  'audio/mpeg,audio/wav,audio/mp4,.mp3,.wav,.m4a',
  'video/quicktime,.mov',
].join(',');
// Audio and video in a brand kit (voice-overs, music, footage) run far larger
// than a document, so they get their own cap - it matches the server's.
export const MAX_MEDIA_MB = 500;

export const isMediaFile = (file: File): boolean => file.type.startsWith('audio/') || file.type.startsWith('video/');

// The largest upload allowed for this file: the media cap for audio and video
// in a brand kit, the document cap for everything else.
export const maxMbFor = (file: File, kind: DocKind): number =>
  kind === 'brand' && isMediaFile(file) ? MAX_MEDIA_MB : MAX_MB;

export const isFontType = (mediaType: string, filename = ''): boolean =>
  mediaType.startsWith('font/') || /\.(ttf|otf|woff2)$/i.test(filename);

export const partLabel = (part: BrandPart): string => part.charAt(0).toUpperCase() + part.slice(1);

export const sizeLabel = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export function mediaKindOf(mediaType: string): { label: string; icon: React.ReactNode } {
  if (mediaType === 'text/markdown') return { label: 'Markdown', icon: <FileText size={13} /> };
  if (mediaType === 'text/plain') return { label: 'Text', icon: <FileText size={13} /> };
  if (mediaType === 'text/csv') return { label: 'CSV', icon: <FileText size={13} /> };
  if (mediaType === 'application/json') return { label: 'JSON', icon: <FileText size={13} /> };
  if (mediaType === 'application/pdf') return { label: 'PDF', icon: <File size={13} /> };
  if (mediaType.startsWith('image/')) return { label: 'Image', icon: <ImageIcon size={13} /> };
  if (mediaType.startsWith('video/')) return { label: 'Video', icon: <Film size={13} /> };
  if (mediaType.startsWith('audio/')) return { label: 'Audio', icon: <Music size={13} /> };
  if (isFontType(mediaType)) return { label: 'Font', icon: <Type size={13} /> };
  return { label: mediaType || 'File', icon: <File size={13} /> };
}

// The server error body is `{ error: string }`, but fetch's json() is untyped -
// narrow it by hand instead of trusting an `any`.
export function errorFrom(body: unknown, status: number): string {
  if (body && typeof body === 'object' && 'error' in body) {
    const err = (body as { error?: unknown }).error;
    if (typeof err === 'string') return err;
  }
  return `upload failed (${status})`;
}

// Uploads are the raw body with the name in a header, the same shape task
// attachments use, so the server needs no multipart parser.
export async function uploadDoc(
  projectId: string,
  file: File,
  meta: { title?: string; description?: string; kind?: DocKind; part?: BrandPart } = {},
): Promise<Doc> {
  const params = new URLSearchParams();
  if (meta.title) params.set('title', meta.title);
  if (meta.description) params.set('description', meta.description);
  if (meta.kind) params.set('kind', meta.kind);
  if (meta.kind === 'brand' && meta.part) params.set('part', meta.part);
  const qs = params.toString();
  const res = await fetch(`/api/projects/${projectId}/docs/upload${qs ? `?${qs}` : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream', 'x-filename': file.name },
    body: file,
  });
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => ({}));
    throw new Error(errorFrom(body, res.status));
  }
  return (await res.json()) as Doc;
}

export async function replaceDocFile(docId: number, file: File): Promise<Doc> {
  const res = await fetch(`/api/docs/${docId}/file`, {
    method: 'PUT',
    headers: { 'Content-Type': file.type || 'application/octet-stream', 'x-filename': file.name },
    body: file,
  });
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => ({}));
    throw new Error(errorFrom(body, res.status));
  }
  return (await res.json()) as Doc;
}

// Break a plan document down into proposed tasks: a plan session named after
// the document runs the breakdown prompt silently, and the review dialog opens
// on what it proposes - see planMode.breakdownFromDoc() on the server.
export function breakdownDoc(projectId: string, docId: number): Promise<DocBreakdownResult> {
  return api.post<DocBreakdownResult>(`/api/projects/${projectId}/docs/${docId}/breakdown`);
}

// Start the brand kit: the server creates the project's notes document from its
// template, or returns the one already there.
export function startBrandNotes(projectId: string): Promise<Doc> {
  return api.post<Doc>(`/api/projects/${projectId}/docs/brand-notes`);
}
