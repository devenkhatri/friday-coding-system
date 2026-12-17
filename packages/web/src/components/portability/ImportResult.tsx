import type { ReactNode } from 'react';
import { Button, Modal } from '../../ui';

// Shown once after a task or project import actually writes something, instead
// of the old one-line toast: what happened (title), the server's notes on it
// (what was created, what was skipped and why), and one primary action that
// takes the operator straight to the result. The caller owns the result's
// shape (a task's id, a project's id) and decides what "open" means, so this
// component only renders what it is given.
export function ImportResult({
  open,
  onClose,
  title,
  // What landed and where, in plain language - a plain success has nothing in
  // `notes`, so without this the dialog would say nothing beyond its own
  // title. Optional because the export buttons render no result dialog at all.
  summary,
  notes,
  primary,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  summary?: ReactNode;
  notes: string[];
  primary?: { label: string; onClick: () => void };
}) {
  return (
    <Modal open={open} onClose={onClose} title={title} width={440}>
      <div className="space-y-3.5">
        {summary}
        {notes.length > 0 && (
          <ul className="space-y-1.5 text-[12.5px] text-muted list-disc list-outside pl-4">
            {notes.map((note, i) => (
              <li key={i}>{note}</li>
            ))}
          </ul>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <Button onClick={onClose}>Close</Button>
          {primary && (
            <Button variant="primary" onClick={primary.onClick}>
              {primary.label}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
