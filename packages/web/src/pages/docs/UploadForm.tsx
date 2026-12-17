import { BRAND_PARTS, DOC_KINDS, type BrandPart, type DocKind } from '../../api';
import { Button, Input, Modal, Select } from '../../ui';
import { partLabel } from './helpers';

// A small segmented control for the one thing every upload or note has to say
// up front: is this a reference an agent reads on demand, a plan the Docs
// tab can break down into tasks, or a piece of the brand kit? Reference is the
// default, since most of what lands here is exactly what it always was.
const KIND_LABEL: Record<DocKind, string> = { reference: 'Reference', plan: 'Plan', brand: 'Brand' };

export function KindToggle({
  value,
  onChange,
  label,
}: {
  value: DocKind;
  onChange: (kind: DocKind) => void;
  label: string;
}) {
  return (
    <div className="inline-flex rounded-lg border border-bord overflow-hidden shrink-0" role="group" aria-label={label}>
      {DOC_KINDS.map(k => (
        <button
          key={k}
          type="button"
          onClick={() => onChange(k)}
          aria-pressed={value === k}
          className={`px-2.5 h-7 text-[11.5px] font-medium capitalize transition-colors ${
            value === k ? 'bg-accent text-accent-fg' : 'text-muted hover:text-ink'
          }`}
        >
          {KIND_LABEL[k]}
        </button>
      ))}
    </div>
  );
}

// Which piece of the brand kit a brand document is. Shown only once Brand is
// the chosen kind, in the upload controls and the new-note form alike.
export function PartSelect({
  value,
  onChange,
  label,
  className = '',
}: {
  value: BrandPart;
  onChange: (part: BrandPart) => void;
  label: string;
  className?: string;
}) {
  return (
    <Select
      value={value}
      onChange={e => onChange(e.target.value as BrandPart)}
      aria-label={label}
      className={`h-7.5! text-[12.5px] ${className}`}
    >
      {BRAND_PARTS.map(p => (
        <option key={p} value={p}>
          {partLabel(p)}
        </option>
      ))}
    </Select>
  );
}

export interface NewNoteDraft {
  title: string;
  description: string;
  kind: DocKind;
  part: BrandPart;
}

// The "New note" modal: the only place a text document is created outright
// rather than uploaded, so it is where kind gets asked most plainly.
export function NewNoteModal({
  note,
  error,
  onChange,
  onClose,
  onCreate,
}: {
  note: NewNoteDraft | null;
  error: string;
  onChange: (next: NewNoteDraft) => void;
  onClose: () => void;
  onCreate: () => void;
}) {
  return (
    <Modal open={!!note} onClose={onClose} title="New note" width={460}>
      <div className="flex items-center justify-between mb-3">
        <label className="block text-[12px] font-medium text-muted" id="new-note-kind-label">
          What kind of document is this?
        </label>
        <KindToggle
          value={note?.kind ?? 'reference'}
          onChange={kind => note && onChange({ ...note, kind })}
          label="Document kind"
        />
      </div>
      {note?.kind === 'brand' && (
        <div className="flex items-center justify-between mb-3">
          <span className="text-[12px] font-medium text-muted">Which part of the brand kit?</span>
          <PartSelect value={note.part} onChange={part => onChange({ ...note, part })} label="Brand part" />
        </div>
      )}
      <label className="block text-[12px] font-medium text-muted mb-1" htmlFor="new-note-title">
        Title
      </label>
      <Input
        id="new-note-title"
        autoFocus
        value={note?.title ?? ''}
        onChange={e => note && onChange({ ...note, title: e.target.value })}
        onKeyDown={e => {
          if (e.key === 'Enter') onCreate();
        }}
        placeholder="Coding standards"
      />
      <label className="block text-[12px] font-medium text-muted mb-1 mt-3" htmlFor="new-note-description">
        What is it for?
      </label>
      <Input
        id="new-note-description"
        value={note?.description ?? ''}
        onChange={e => note && onChange({ ...note, description: e.target.value })}
        onKeyDown={e => {
          if (e.key === 'Enter') onCreate();
        }}
        placeholder="One line the agent reads before opening it"
      />
      {error && <div className="text-[13px] text-danger mt-2">{error}</div>}
      <div className="flex justify-end gap-2 mt-4">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" onClick={onCreate} disabled={!note?.title.trim()}>
          Create
        </Button>
      </div>
    </Modal>
  );
}
