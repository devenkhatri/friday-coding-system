import { useRef, useState } from 'react';
import { Palette, Plus, Search, Upload } from 'lucide-react';
import { BRAND_PARTS, type BrandPart, type Doc, type DocBreakdownResult, type DocKind } from '../../api';
import { Button, Input, Spinner, timeAgo } from '../../ui';
import { DOC_ACCEPT, mediaKindOf, MAX_MB, MAX_MEDIA_MB, partLabel } from './helpers';
import { KindToggle, PartSelect } from './UploadForm';
import { PlanBadge } from './PlanBadge';

// The left column: search, the three sections (Reference, Plans and Brand kit -
// a plan row also carries its own derived badge and action, and the brand kit
// is grouped by part), and the upload surface. Split
// out of the old single-file Docs.tsx (docs/workflow-simplification-plan.md,
// Phase 4, step 12).

function DocRow({
  doc,
  active,
  onOpen,
  projectId,
  prefix,
  onBrokenDown,
}: {
  doc: Doc;
  active: boolean;
  onOpen: () => void;
  projectId: string;
  prefix: string | null;
  onBrokenDown: (doc: Doc, result: DocBreakdownResult) => void;
}) {
  const kind = mediaKindOf(doc.media_type);
  return (
    <div className={`transition-colors ${active ? 'bg-accent-soft' : 'hover:bg-panel2'}`}>
      <button
        onClick={onOpen}
        aria-current={active ? 'true' : undefined}
        className="flex items-start gap-2.5 w-full px-3 py-2.5 text-left"
      >
        <span className={`mt-0.5 shrink-0 ${active ? 'text-accent' : 'text-faint'}`}>{kind.icon}</span>
        <span className="min-w-0 flex-1">
          <span className={`block text-[13px] font-medium truncate ${active ? 'text-accent' : 'text-ink'}`}>
            {doc.title}
          </span>
          {doc.description && <span className="block text-[12px] text-muted truncate mt-0.5">{doc.description}</span>}
          <span className="block text-[11px] text-faint mt-0.5">
            {kind.label} · {timeAgo(doc.updated_at)}
          </span>
        </span>
      </button>
      {doc.kind === 'plan' && (
        <div className="px-3 pb-2.5 -mt-1">
          <PlanBadge doc={doc} projectId={projectId} prefix={prefix} onBrokenDown={onBrokenDown} />
        </div>
      )}
    </div>
  );
}

function SectionHeading({ title, count }: { title: string; count: number }) {
  return (
    <div className="flex items-baseline gap-1.5 px-3 pt-2.5 pb-1 text-[10.5px] font-semibold uppercase tracking-wide text-faint">
      {title}
      {count > 0 && <span className="font-normal">{count}</span>}
    </div>
  );
}

function Section({
  title,
  docs,
  current,
  onOpen,
  projectId,
  prefix,
  onBrokenDown,
}: {
  title: string;
  docs: Doc[];
  current: Doc | null;
  onOpen: (d: Doc) => void;
  projectId: string;
  prefix: string | null;
  onBrokenDown: (doc: Doc, result: DocBreakdownResult) => void;
}) {
  if (docs.length === 0) return null;
  return (
    <div>
      <SectionHeading title={title} count={docs.length} />
      {docs.map(d => (
        <DocRow
          key={d.id}
          doc={d}
          active={current?.id === d.id}
          onOpen={() => onOpen(d)}
          projectId={projectId}
          prefix={prefix}
          onBrokenDown={onBrokenDown}
        />
      ))}
    </div>
  );
}

// The brand kit: its documents grouped by part in BRAND_PARTS order, or, when
// the project has none yet, the button that creates the notes document.
function BrandSection({
  docs,
  hasBrand,
  current,
  onOpen,
  projectId,
  prefix,
  onBrokenDown,
  onStartBrandKit,
}: {
  docs: Doc[];
  hasBrand: boolean;
  current: Doc | null;
  onOpen: (d: Doc) => void;
  projectId: string;
  prefix: string | null;
  onBrokenDown: (doc: Doc, result: DocBreakdownResult) => void;
  onStartBrandKit: () => Promise<void>;
}) {
  const [starting, setStarting] = useState(false);
  if (hasBrand && docs.length === 0) return null;
  const groups = BRAND_PARTS.map(part => ({ part, docs: docs.filter(d => d.part === part) })).filter(
    g => g.docs.length > 0,
  );
  return (
    <div>
      <SectionHeading title="Brand kit" count={docs.length} />
      {!hasBrand && (
        <div className="px-3 pb-2.5">
          <p className="text-[12px] text-muted mb-2">Logos, fonts, colours and voice for the videos Friday makes.</p>
          <Button
            size="sm"
            className="w-full"
            disabled={starting}
            onClick={() => {
              setStarting(true);
              void onStartBrandKit().finally(() => setStarting(false));
            }}
          >
            {starting ? <Spinner /> : <Palette size={12} />} Start brand kit
          </Button>
        </div>
      )}
      {groups.map(g => (
        <div key={g.part}>
          <div className="px-3 pt-1.5 pb-0.5 text-[11px] font-medium text-muted">{partLabel(g.part)}</div>
          {g.docs.map(d => (
            <DocRow
              key={d.id}
              doc={d}
              active={current?.id === d.id}
              onOpen={() => onOpen(d)}
              projectId={projectId}
              prefix={prefix}
              onBrokenDown={onBrokenDown}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

export function DocList({
  docs,
  shown,
  current,
  search,
  onSearchChange,
  onOpen,
  projectId,
  prefix,
  onBrokenDown,
  busy,
  onFiles,
  onNewNote,
  onStartBrandKit,
}: {
  docs: Doc[];
  shown: Doc[];
  current: Doc | null;
  search: string;
  onSearchChange: (v: string) => void;
  onOpen: (d: Doc) => void;
  projectId: string;
  prefix: string | null;
  onBrokenDown: (doc: Doc, result: DocBreakdownResult) => void;
  busy: number;
  onFiles: (files: FileList | File[], kind: DocKind, part: BrandPart) => void;
  onNewNote: (kind: DocKind, part: BrandPart) => void;
  onStartBrandKit: () => Promise<void>;
}) {
  const [over, setOver] = useState(false);
  const [uploadKind, setUploadKind] = useState<DocKind>('reference');
  const [uploadPart, setUploadPart] = useState<BrandPart>('other');
  const fileInput = useRef<HTMLInputElement>(null);
  const reference = shown.filter(d => d.kind === 'reference');
  const plans = shown.filter(d => d.kind === 'plan');
  const brand = shown.filter(d => d.kind === 'brand');
  const hasBrand = docs.some(d => d.kind === 'brand');

  return (
    <div className="w-full lg:w-[280px] lg:shrink-0">
      <div className="relative mb-2">
        <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-faint pointer-events-none" />
        <Input
          value={search}
          onChange={e => onSearchChange(e.target.value)}
          placeholder="Search documents"
          aria-label="Search documents"
          className="pl-8"
        />
      </div>
      <div
        onDragOver={e => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={e => {
          e.preventDefault();
          setOver(false);
          if (e.dataTransfer.files.length) onFiles(e.dataTransfer.files, uploadKind, uploadPart);
        }}
        className={`bg-panel border rounded-xl overflow-hidden transition-colors ${over ? 'border-accent border-dashed' : 'border-bord'}`}
      >
        {docs.length === 0 && (
          <div className="px-3 py-4 text-[12.5px] text-faint">Nothing here yet. Drop a file, or write a note.</div>
        )}
        {docs.length > 0 && shown.length === 0 && (
          <div className="px-3 py-4 text-[12.5px] text-faint">No document matches "{search.trim()}".</div>
        )}
        <Section
          title="Reference"
          docs={reference}
          current={current}
          onOpen={onOpen}
          projectId={projectId}
          prefix={prefix}
          onBrokenDown={onBrokenDown}
        />
        <Section
          title="Plans"
          docs={plans}
          current={current}
          onOpen={onOpen}
          projectId={projectId}
          prefix={prefix}
          onBrokenDown={onBrokenDown}
        />
        {(hasBrand || search.trim() === '') && (
          <BrandSection
            docs={brand}
            hasBrand={hasBrand}
            current={current}
            onOpen={onOpen}
            projectId={projectId}
            prefix={prefix}
            onBrokenDown={onBrokenDown}
            onStartBrandKit={onStartBrandKit}
          />
        )}
      </div>
      <div className="flex items-center justify-between mt-2 mb-1">
        <span className="text-[11px] text-faint">New document:</span>
        <KindToggle value={uploadKind} onChange={setUploadKind} label="New document kind" />
      </div>
      {uploadKind === 'brand' && (
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[11px] text-faint">Part of the kit:</span>
          <PartSelect value={uploadPart} onChange={setUploadPart} label="Brand part" />
        </div>
      )}
      <div className="flex gap-2">
        <Button size="sm" className="flex-1" onClick={() => onNewNote(uploadKind, uploadPart)}>
          <Plus size={12} /> New note
        </Button>
        <Button size="sm" className="flex-1" onClick={() => fileInput.current?.click()} disabled={busy > 0}>
          {busy > 0 ? <Spinner /> : <Upload size={12} />} Upload
        </Button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          accept={DOC_ACCEPT}
          data-testid="doc-upload"
          onChange={e => {
            if (e.target.files?.length) onFiles(e.target.files, uploadKind, uploadPart);
            e.target.value = '';
          }}
        />
      </div>
      <p className="text-[11.5px] text-faint mt-2">
        Drop files on the list: markdown, text, CSV, JSON, images, SVG, PDFs and fonts, up to {MAX_MB} MB. Brand audio
        and video go up to {MAX_MEDIA_MB} MB.
      </p>
    </div>
  );
}
