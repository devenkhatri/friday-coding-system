import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Copy, Pencil, Trash2, Upload } from 'lucide-react';
import { api, type BrandPart, type Doc, type DocBreakdownResult, type DocDetail } from '../../api';
import {
  Button,
  Input,
  MarkdownView,
  Modal,
  Spinner,
  Textarea,
  ViewModeToggle,
  timeAgo,
  toastError,
  useToast,
  type ViewMode,
} from '../../ui';
import { DOC_ACCEPT, MAX_MB, mediaKindOf, replaceDocFile, sizeLabel } from './helpers';
import { DocPreview } from './DocPreview';
import { InlineField } from './InlineField';
import { PlanBadge } from './PlanBadge';
import { PartSelect } from './UploadForm';

// The right pane: the selected document, open for reading or editing. Split
// out of the old single-file Docs.tsx (docs/workflow-simplification-plan.md,
// Phase 4, step 12); a plan document also shows its derived badge up top.

export function DocPane({
  doc,
  projectId,
  prefix,
  onDirty,
  onChanged,
  onDeleted,
  onBrokenDown,
}: {
  doc: Doc;
  projectId: string;
  prefix: string | null;
  onDirty: (dirty: boolean) => void;
  onChanged: (next?: Doc) => Promise<void>;
  onDeleted: () => Promise<void>;
  onBrokenDown: (doc: Doc, result: DocBreakdownResult) => void;
}) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [dirty, setDirty] = useState(false);
  const [mode, setMode] = useState<ViewMode>('raw');
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [slugModal, setSlugModal] = useState<string | null>(null);
  const [slugErr, setSlugErr] = useState('');
  const replaceInput = useRef<HTMLInputElement>(null);
  const kind = mediaKindOf(doc.media_type);
  const reference = `@doc:${doc.slug}`;
  const fileUrl = `/api/attachments/${doc.attachment_id}`;

  // The content comes with the detail; keying on updated_at refetches after a save
  // or a replaced file without a manual invalidation.
  const { data: detail } = useQuery<DocDetail>({
    queryKey: ['doc', doc.id, doc.updated_at],
    queryFn: () => api.get(`/api/docs/${doc.id}`),
    enabled: doc.editable,
  });

  useEffect(() => {
    if (!dirty) setText(detail?.content ?? '');
  }, [detail?.content, dirty]);
  useEffect(() => {
    onDirty(dirty);
  }, [dirty, onDirty]);

  const saveMeta = async (patch: Partial<Pick<Doc, 'title' | 'description' | 'slug'> & { part: BrandPart }>) => {
    try {
      const next = await api.put<Doc>(`/api/docs/${doc.id}`, patch);
      await onChanged(next);
    } catch (err) {
      toastError(err);
      throw err;
    }
  };

  const saveContent = async () => {
    setSaving(true);
    try {
      await api.put(`/api/docs/${doc.id}`, { content: text });
      setDirty(false);
      await onChanged();
      toast(`${doc.title} saved`);
    } catch (err) {
      toastError(err);
    } finally {
      setSaving(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(reference);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast('Could not reach the clipboard', 'error');
    }
  };

  const renameSlug = async () => {
    if (slugModal == null) return;
    setSlugErr('');
    try {
      await saveMeta({ slug: slugModal.trim() });
      setSlugModal(null);
    } catch (err) {
      setSlugErr(err instanceof Error ? err.message : 'Something went wrong');
    }
  };

  const replace = async (file: File) => {
    // Replacing a file goes through the in-memory route, so it keeps the small
    // cap; a larger brand audio or video file is uploaded as a new document.
    if (file.size > MAX_MB * 1024 * 1024) {
      toast(`${file.name} is over ${MAX_MB} MB`, 'error');
      return;
    }
    try {
      const next = await replaceDocFile(doc.id, file);
      setDirty(false);
      await onChanged(next);
      toast(`${doc.title} replaced with ${file.name}`);
    } catch (err) {
      toastError(err);
    }
  };

  const remove = async () => {
    if (!confirm(`Delete "${doc.title}"? Anything that says ${reference} will stop resolving.`)) return;
    try {
      await api.del(`/api/docs/${doc.id}`);
      toast(`${doc.title} deleted`);
      await onDeleted();
    } catch (err) {
      toastError(err);
    }
  };

  return (
    <div>
      <div className="flex items-start gap-3 mb-1">
        <div className="min-w-0 flex-1">
          <InlineField
            value={doc.title}
            placeholder="Title"
            ariaLabel="Document title"
            onSave={v => saveMeta({ title: v })}
            className="text-[17px] font-semibold text-ink-strong font-display"
          />
          <InlineField
            value={doc.description}
            placeholder="What is this document for? One line the agent reads before opening it."
            ariaLabel="Document description"
            onSave={v => saveMeta({ description: v })}
            className="text-[13px] text-muted mt-0.5"
          />
          {doc.kind === 'brand' && doc.part && (
            <div className="flex items-center gap-2 mt-1.5">
              <span className="text-[12px] text-faint">Part of the kit</span>
              <PartSelect
                value={doc.part}
                onChange={part => void saveMeta({ part }).catch(() => undefined)}
                label="Brand part"
              />
            </div>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0 pt-1">
          <button
            onClick={() => replaceInput.current?.click()}
            title="Replace the file"
            aria-label="Replace the file"
            className="text-faint hover:text-ink transition-colors p-1"
          >
            <Upload size={14} />
          </button>
          <input
            ref={replaceInput}
            type="file"
            hidden
            accept={DOC_ACCEPT}
            data-testid="doc-replace"
            onChange={e => {
              const f = e.target.files?.[0];
              if (f) void replace(f);
              e.target.value = '';
            }}
          />
          <button
            onClick={() => void remove()}
            title="Delete"
            aria-label={`Delete ${doc.title}`}
            className="text-faint hover:text-danger transition-colors p-1"
          >
            <Trash2 size={14} />
          </button>
        </div>
      </div>

      {doc.kind === 'plan' && (
        <div className="mb-3">
          <PlanBadge doc={doc} projectId={projectId} prefix={prefix} onBrokenDown={onBrokenDown} />
        </div>
      )}

      <div className="flex items-center gap-2 flex-wrap text-[12px] text-faint mb-4">
        <span className="inline-flex items-center gap-1">
          {kind.icon} {kind.label}
        </span>
        <span>·</span>
        <span>{sizeLabel(doc.bytes)}</span>
        <span>·</span>
        <span>edited {timeAgo(doc.updated_at)}</span>
        <span className="flex-1" />
        <span className="inline-flex items-center gap-1 rounded-md border border-bord bg-panel pl-2 pr-1 h-7">
          <code className="text-[12px] text-ink">{reference}</code>
          <button
            onClick={() => void copy()}
            title="Copy the reference"
            aria-label="Copy the reference"
            className={`p-1 rounded transition-colors ${copied ? 'text-ok' : 'text-faint hover:text-ink'}`}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
          <button
            onClick={() => {
              setSlugErr('');
              setSlugModal(doc.slug);
            }}
            title="Rename the reference"
            aria-label="Rename the reference"
            className="p-1 rounded text-faint hover:text-ink transition-colors"
          >
            <Pencil size={12} />
          </button>
        </span>
      </div>

      {doc.editable ? (
        <>
          <div className="flex items-center gap-2 mb-2">
            {doc.media_type === 'text/markdown' && <ViewModeToggle mode={mode} onChange={setMode} label="document" />}
            <span className="flex-1" />
            <Button variant="primary" size="sm" onClick={() => void saveContent()} disabled={!dirty || saving}>
              {saving ? <Spinner /> : null} Save
            </Button>
          </div>
          {mode === 'preview' && doc.media_type === 'text/markdown' ? (
            <div className="bg-panel border border-bord rounded-xl px-5 py-4 min-h-[240px]">
              <MarkdownView text={text} mode="preview" />
            </div>
          ) : detail ? (
            <Textarea
              rows={22}
              value={text}
              onChange={e => {
                setText(e.target.value);
                setDirty(true);
              }}
              aria-label="Document content"
              className="font-mono text-[12.5px]! leading-relaxed"
              spellCheck={false}
            />
          ) : (
            <div className="h-40 flex items-center justify-center">
              <Spinner />
            </div>
          )}
        </>
      ) : (
        <DocPreview doc={doc} fileUrl={fileUrl} />
      )}

      <Modal open={slugModal != null} onClose={() => setSlugModal(null)} title="Rename the reference" width={440}>
        <div className="flex items-center gap-1">
          <span className="text-[13px] text-muted">@doc:</span>
          <Input
            autoFocus
            value={slugModal ?? ''}
            onChange={e => setSlugModal(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') void renameSlug();
            }}
            placeholder="coding-standards"
            aria-label="Reference name"
          />
        </div>
        <p className="text-[12px] text-faint mt-2">Lowercase letters, digits and dashes.</p>
        <p className="text-[12px] text-warn mt-1">
          Anything already written as {reference} will stop resolving until it is updated.
        </p>
        {slugErr && <div className="text-[13px] text-danger mt-2">{slugErr}</div>}
        <div className="flex justify-end gap-2 mt-3">
          <Button onClick={() => setSlugModal(null)}>Cancel</Button>
          <Button
            variant="primary"
            onClick={() => void renameSlug()}
            disabled={!slugModal?.trim() || slugModal.trim() === doc.slug}
          >
            Rename
          </Button>
        </div>
      </Modal>
    </div>
  );
}
