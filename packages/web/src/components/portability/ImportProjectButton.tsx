import { useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api, type ProjectImportPreview, type ProjectImportResult } from '../../api';
import { Button, Field, Input, Modal, toastError } from '../../ui';
import { uploadImport } from './upload';
import { ImportResult } from './ImportResult';

// The non-zero counts of what a project import actually wrote, in the order
// they read best: the tasks first (with how many landed done), then the
// project's shape (repos, workflows, labels), then what rode along with it
// (documents, memory files, lessons, restored dependency edges).
function createdLine(created: ProjectImportResult['created']): string {
  return [
    created.tasks > 0 &&
      `${created.tasks} task${created.tasks === 1 ? '' : 's'}${created.done > 0 ? ` (${created.done} done)` : ''}`,
    created.repos > 0 && `${created.repos} repo${created.repos === 1 ? '' : 's'}`,
    created.workflows > 0 && `${created.workflows} workflow${created.workflows === 1 ? '' : 's'}`,
    created.labels > 0 && `${created.labels} label${created.labels === 1 ? '' : 's'}`,
    created.docs > 0 && `${created.docs} document${created.docs === 1 ? '' : 's'}`,
    created.memory_files > 0 && `${created.memory_files} memory file${created.memory_files === 1 ? '' : 's'}`,
    created.lessons > 0 && `${created.lessons} lesson${created.lessons === 1 ? '' : 's'}`,
    created.edges > 0 && `${created.edges} dependency link${created.edges === 1 ? '' : 's'} restored`,
    created.skipped > 0 && `${created.skipped} skipped`,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function ImportProjectButton() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const [token, setToken] = useState<string | null>(null);
  const [summary, setSummary] = useState<ProjectImportPreview | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ProjectImportResult | null>(null);

  const close = () => {
    setSummary(null);
    setToken(null);
  };

  const pick = async (file: File) => {
    setBusy(true);
    try {
      const staged = await uploadImport(file);
      if (staged.kind !== 'project' || !staged.summary) throw new Error('this file is not a Friday project export');
      // `kind` guarantees the shape here; ImportUpload's `summary` is not a
      // discriminated union because the same field also carries a task preview.
      const summary = staged.summary as ProjectImportPreview;
      setToken(staged.token);
      setSummary(summary);
      // A name already taken on this instance would fail the first Import
      // click, so a fresh, likely-free one is pre-filled instead.
      setName(summary.name_taken ? `${summary.name} (imported)` : summary.name);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    setBusy(true);
    try {
      const res = await api.post<ProjectImportResult>('/api/projects/import', { token, name });
      await qc.invalidateQueries();
      close();
      setResult(res);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept=".json,application/json"
        aria-label="Import project file"
        hidden
        onChange={e => {
          const f = e.target.files?.[0];
          if (f) void pick(f);
          e.target.value = '';
        }}
      />
      <Button size="sm" disabled={busy} onClick={() => inputRef.current?.click()}>
        <Upload size={13} /> Import project
      </Button>

      <Modal open={!!summary} onClose={close} title="Import this project?" width={520}>
        {summary && (
          <div className="space-y-3.5">
            <Field
              label="Name here"
              hint={
                summary.name_taken
                  ? `A project called "${summary.name}" already exists here, so the import needs a different name.`
                  : 'Must be free on this instance; importing never merges into an existing project.'
              }
            >
              <Input autoFocus value={name} onChange={e => setName(e.target.value)} />
            </Field>
            <div className="border border-bord rounded-lg p-3 text-[12.5px] text-muted space-y-1">
              <div>
                {summary.tasks} task{summary.tasks === 1 ? '' : 's'}, {summary.labels} label
                {summary.labels === 1 ? '' : 's'}, {summary.memory_files} memory file
                {summary.memory_files === 1 ? '' : 's'}
                {summary.docs > 0 && `, ${summary.docs} document${summary.docs === 1 ? '' : 's'}`}
              </div>
              {summary.workflows.length > 0 && <div>Workflows: {summary.workflows.join(', ')}</div>}
              {summary.repos.length > 0 && <div>Repos: {summary.repos.join(', ')}</div>}
            </div>
            <p className="text-[12px] text-faint leading-relaxed">
              Repos are registered by name with no checkout - sync them from Project settings afterwards. Nothing about
              the other machine comes with it: no folder paths, no GitHub accounts, no tokens.
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <Button onClick={close}>Cancel</Button>
              <Button variant="primary" disabled={busy || !name.trim()} onClick={() => void confirm()}>
                {busy ? 'Importing...' : 'Import'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <ImportResult
        open={result != null}
        onClose={() => setResult(null)}
        title="Project imported"
        summary={
          result && (
            <div className="space-y-1">
              <div className="text-[13px] text-ink">
                <b>{result.name}</b> was created.
              </div>
              {createdLine(result.created) && (
                <div className="text-[12px] text-muted">{createdLine(result.created)}</div>
              )}
            </div>
          )
        }
        notes={result?.notes ?? []}
        primary={
          result
            ? {
                label: 'Open project settings',
                onClick: () => {
                  navigate(`/projects/${result.project_id}/settings`);
                  setResult(null);
                },
              }
            : undefined
        }
      />
    </>
  );
}
