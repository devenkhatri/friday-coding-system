import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileText, ImageIcon, Paperclip, X } from 'lucide-react';
import { api, type Attachment } from '../api';
import { Spinner, toastError, useToast } from '../ui';

// Attaching a screenshot of a bug, or a PDF spec, to something an agent will read.
//
// Uploads send the file as the raw request body rather than multipart: one file
// per request, the browser can post a File object as-is, and it saves the server
// a multipart parser. The name rides in a header because a body cannot carry it.
//
// Before a task exists there is nothing to own the files, so the form generates a
// bucket token, uploads against that, and the server re-owns everything to the
// task when Create is pressed.

export const newBucket = (): string =>
  crypto.randomUUID?.() ?? `b-${Date.now()}-${Math.random().toString(36).slice(2)}`;

const MAX_MB = 25;

const isImage = (t: string) => t.startsWith('image/');
const isVideo = (t: string) => t.startsWith('video/');
const sizeLabel = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export interface Target {
  // Either a bucket token (nothing owns the files yet) or a real owner.
  bucket?: string;
  ownerKind?: 'task' | 'plan_session';
  ownerId?: number;
}

export const ATTACHMENT_ACCEPT =
  'image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain,text/markdown,text/csv,application/json';

function query(target: Target): string {
  return target.bucket
    ? `owner_kind=bucket&bucket=${encodeURIComponent(target.bucket)}`
    : `owner_kind=${target.ownerKind}&owner_id=${target.ownerId}`;
}

// A stable identity for "no files yet", so a render before the listing lands
// does not hand callers a fresh [] and retrigger anything keyed on items.
const EMPTY: Attachment[] = [];

// The upload/remove/list plumbing behind every attach surface - the dashed
// drop zone below, and PromptBox's inline attach row - so both read and
// mutate the same list rather than drifting out of sync with each other.
//
// These surfaces are only ever for what a person chooses to attach, never for
// what a run produced - evidence has its own home inline under the step that
// produced it - so the listing request narrows to kind=input at the source
// rather than fetching everything and hiding evidence in the UI.
//
// The listing is a react-query query like everything else on the page, so a
// `state` event refetches it (live.ts) - which is what empties a chat box's
// attach row the moment its files go out with a message, and what shows a file
// someone attached from another tab.
//
// pendingOnly narrows it further, to the files still waiting to be sent. A chat
// box wants that: an attach row is what the next message will carry, not a
// record of what earlier ones already did. A surface that is the file list
// itself - the dashed drop zone on a draft, a whiteboard - leaves it off.
export function useAttachmentUploads(target: Target, opts: { pendingOnly?: boolean } = {}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(0);
  const key = query(target);
  const url = `/api/attachments?${key}&kind=input${opts.pendingOnly ? '&pending=1' : ''}`;

  const { data } = useQuery<Attachment[]>({
    queryKey: ['attachments', url],
    queryFn: () => api.get<{ attachments: Attachment[] }>(url).then(r => r.attachments),
  });
  const items = data ?? EMPTY;

  // An upload or removal the person just did is always fresher than a listing
  // already in flight when it happened, so that listing is canceled before the
  // new truth is written - without this, one resolving a moment later would
  // silently put back a file they just removed.
  const write = useCallback(
    async (next: (prev: Attachment[]) => Attachment[]) => {
      await qc.cancelQueries({ queryKey: ['attachments', url] });
      qc.setQueryData<Attachment[]>(['attachments', url], prev => next(prev ?? []));
    },
    [qc, url],
  );

  const upload = useCallback(
    async (files: FileList | File[]) => {
      for (const file of Array.from(files)) {
        if (file.size > MAX_MB * 1024 * 1024) {
          toast(`${file.name} is over ${MAX_MB} MB`, 'error');
          continue;
        }
        setBusy(n => n + 1);
        try {
          const res = await fetch(`/api/attachments?${key}`, {
            method: 'POST',
            headers: { 'Content-Type': file.type || 'application/octet-stream', 'x-filename': file.name },
            body: file,
          });
          if (!res.ok) {
            const body: unknown = await res.json().catch(() => ({}));
            const message = (body as { error?: string }).error ?? `upload failed (${res.status})`;
            throw new Error(message);
          }
          const saved = (await res.json()) as Attachment;
          await write(prev => [...prev, saved]);
        } catch (err) {
          toastError(err);
        } finally {
          setBusy(n => n - 1);
        }
      }
    },
    [key, toast, write],
  );

  const remove = useCallback(
    async (id: number) => {
      try {
        await api.del(`/api/attachments/${id}`);
        await write(prev => prev.filter(a => a.id !== id));
      } catch (err) {
        toastError(err);
      }
    },
    [write],
  );

  return { items, busy, upload, remove };
}

// The thumbnail grid shared by the dashed drop zone and PromptBox's inline
// attach row: an image tile, or a file icon and name for anything else.
export function AttachmentThumbs({ items, onRemove }: { items: Attachment[]; onRemove: (id: number) => void }) {
  if (!items.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {items.map(a => (
        <div key={a.id} className="group relative border border-bord rounded-lg overflow-hidden bg-panel2">
          {isImage(a.media_type) ? (
            <a href={`/api/attachments/${a.id}`} target="_blank" rel="noreferrer" title={a.filename}>
              <img src={`/api/attachments/${a.id}`} alt={a.filename} className="h-16 w-24 object-cover block" />
            </a>
          ) : (
            <a
              href={`/api/attachments/${a.id}`}
              target="_blank"
              rel="noreferrer"
              className="h-16 w-24 flex flex-col items-center justify-center gap-1 px-1.5 text-center"
            >
              <FileText size={16} className="text-faint" />
              <span className="text-[10.5px] text-muted truncate w-full">{a.filename}</span>
            </a>
          )}
          <div
            className="px-1.5 py-1 text-[10.5px] text-faint border-t border-bord truncate w-24"
            title={`${a.filename} · ${sizeLabel(a.bytes)}`}
          >
            {sizeLabel(a.bytes)}
          </div>
          <button
            type="button"
            onClick={() => onRemove(a.id)}
            aria-label={`Remove ${a.filename}`}
            className="absolute top-0.5 right-0.5 w-5 h-5 rounded-full bg-panel/90 border border-bord text-faint hover:text-danger opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition inline-flex items-center justify-center"
          >
            <X size={11} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function AttachmentPicker({
  target,
  label = 'Attach',
  compact = false,
}: {
  target: Target;
  label?: string;
  compact?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const { items, busy, upload, remove } = useAttachmentUploads(target);

  // Pasting a screenshot straight in is the whole point on a bug ticket.
  const onPaste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length) {
      e.preventDefault();
      void upload(files);
    }
  };

  return (
    <div
      onPaste={onPaste}
      onDragOver={e => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={e => {
        e.preventDefault();
        setOver(false);
        if (e.dataTransfer.files.length) void upload(e.dataTransfer.files);
      }}
      className={`rounded-lg border border-dashed transition-colors ${over ? 'border-accent bg-accent-soft' : 'border-bord'} ${compact ? 'p-2' : 'p-3'}`}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        accept={ATTACHMENT_ACCEPT}
        onChange={e => {
          if (e.target.files) void upload(e.target.files);
          e.target.value = '';
        }}
      />
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="inline-flex items-center gap-1.5 text-[12.5px] text-muted hover:text-accent transition-colors"
        >
          <Paperclip size={13} /> {label}
        </button>
        <span className="text-[11.5px] text-faint">drop or paste images, PDFs and text files</span>
        {busy > 0 && <Spinner />}
      </div>

      {items.length > 0 && (
        <div className="mt-2.5">
          <AttachmentThumbs items={items} onRemove={id => void remove(id)} />
        </div>
      )}
    </div>
  );
}

// What a run produced to show its work, as a reviewer reads it: a caption, then
// the thing itself. Text evidence (a test run, a command's output) is shown inline
// rather than as a file to open, because that is the whole content.
export function EvidencePanel({ items }: { items: Attachment[] }) {
  if (!items.length) return null;
  return (
    <div className="space-y-3">
      {items.map(a => (
        <figure key={a.id} className="border border-bord rounded-lg overflow-hidden bg-panel2">
          <figcaption className="px-3 py-1.5 text-[12px] text-muted border-b border-bord flex items-center gap-2">
            <span className="text-ink font-medium truncate flex-1">{a.title ?? a.filename}</span>
            <span className="text-[11px] text-faint shrink-0">{sizeLabel(a.bytes)}</span>
          </figcaption>
          {isImage(a.media_type) ? (
            <a href={`/api/attachments/${a.id}`} target="_blank" rel="noreferrer">
              <img src={`/api/attachments/${a.id}`} alt={a.title ?? a.filename} className="block max-h-80 w-auto" />
            </a>
          ) : isVideo(a.media_type) ? (
            <video controls preload="metadata" className="block max-h-80 w-full bg-black">
              <source src={`/api/attachments/${a.id}`} type={a.media_type} />
            </video>
          ) : a.media_type.startsWith('text/') ? (
            <TextEvidence id={a.id} />
          ) : (
            <a
              href={`/api/attachments/${a.id}`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-2 px-3 py-2.5 text-[13px] text-accent hover:underline"
            >
              <FileText size={14} /> {a.filename}
            </a>
          )}
        </figure>
      ))}
    </div>
  );
}

// Text evidence is fetched rather than embedded in the ticket payload: most of it
// is short, but a full test run is not, and it should not bloat every task load.
function TextEvidence({ id }: { id: number }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(`/api/attachments/${id}`)
      .then(r => r.text())
      .then(t => {
        if (alive) setText(t);
      })
      .catch(() => {
        if (alive) setText('(could not be read)');
      });
    return () => {
      alive = false;
    };
  }, [id]);
  if (text === null)
    return (
      <div className="px-3 py-2.5">
        <Spinner />
      </div>
    );
  return (
    <pre className="px-3 py-2.5 text-[12px] font-mono leading-relaxed text-ink whitespace-pre-wrap max-h-72 overflow-y-auto">
      {text}
    </pre>
  );
}

// Read-only strip for a ticket that already has files, where uploading is not the
// point but seeing what was attached is.
export function AttachmentStrip({ items }: { items: Attachment[] }) {
  if (!items.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {items.map(a => (
        <a
          key={a.id}
          href={`/api/attachments/${a.id}`}
          target="_blank"
          rel="noreferrer"
          className="border border-bord rounded-lg overflow-hidden bg-panel2 hover:border-accent/60 transition-colors"
          title={a.filename}
        >
          {isImage(a.media_type) ? (
            <img src={`/api/attachments/${a.id}`} alt={a.filename} className="h-20 w-28 object-cover block" />
          ) : (
            <span className="h-20 w-28 flex flex-col items-center justify-center gap-1 px-2 text-center">
              <ImageIcon size={16} className="text-faint" />
              <span className="text-[10.5px] text-muted truncate w-full">{a.filename}</span>
            </span>
          )}
        </a>
      ))}
    </div>
  );
}
