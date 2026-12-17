import { useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import {
  api,
  type ProjectDetail,
  type TaskImportPreview,
  type TaskImportSuggestion,
  type TaskImportResult,
} from '../../api';
import { Button, Field, Modal, Select, toastError } from '../../ui';
import { uploadImport } from './upload';
import { RepoSelect } from './RepoSelect';
import { ImportResult } from './ImportResult';

// The non-zero counts of what an import actually wrote, in the order they read
// best: the ticket's own shape (subtasks, comments), then what rode along with
// it (files, documents, labels).
function createdLine(created: TaskImportResult['created']): string {
  return [
    created.subtasks > 0 && `${created.subtasks} subtask${created.subtasks === 1 ? '' : 's'}`,
    created.comments > 0 && `${created.comments} comment${created.comments === 1 ? '' : 's'}`,
    created.attachments > 0 && `${created.attachments} file${created.attachments === 1 ? '' : 's'}`,
    created.docs > 0 && `${created.docs} document${created.docs === 1 ? '' : 's'}`,
    created.labels > 0 && `${created.labels} label${created.labels === 1 ? '' : 's'}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

// Import is two steps on purpose. The file is read and described first, and only
// then - once every repo it came from has been matched to one that exists here -
// does anything land on the board.
export function ImportTaskButton({
  project,
  onOpenTask,
}: {
  project: ProjectDetail;
  // Lets the result dialog jump straight to the imported (or skipped-to)
  // task; omitted where nothing on the page can open one.
  onOpenTask?: (id: number) => void;
}) {
  const qc = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);
  const [token, setToken] = useState<string | null>(null);
  const [summary, setSummary] = useState<TaskImportPreview | null>(null);
  // Keyed by exported repo name; the '' key is the fallback single select shown
  // when the export named no repo at all.
  const [repoIds, setRepoIds] = useState<Record<string, string>>({});
  const [workflowId, setWorkflowId] = useState('');
  // Only meaningful when summary.already_imported is set: skip keeps the
  // existing task, the other choice writes a second, separate one.
  const [skipIfImported, setSkipIfImported] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TaskImportResult | null>(null);

  const close = () => {
    setSummary(null);
    setToken(null);
  };

  const pick = async (file: File) => {
    setBusy(true);
    try {
      const staged = await uploadImport(file);
      const res = await api.get<{
        summary: TaskImportPreview;
        suggested: TaskImportSuggestion;
      }>(`/api/projects/${project.project.id}/tasks/import/preview?token=${staged.token}`);
      setToken(staged.token);
      setSummary(res.summary);
      setRepoIds(Object.fromEntries(res.suggested.repos.map(r => [r.name, r.repo_id ? String(r.repo_id) : ''])));
      setWorkflowId(res.suggested.workflow_id ? String(res.suggested.workflow_id) : '');
      setSkipIfImported(true);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    setBusy(true);
    try {
      const repos = summary?.repos_hint.length
        ? summary.repos_hint.map(name => ({ name, repo_id: repoIds[name] ? Number(repoIds[name]) : null }))
        : repoIds[''] // the fallback select had something chosen even though the export named no repo
          ? [{ name: '', repo_id: Number(repoIds['']) }]
          : [];
      const res = await api.post<TaskImportResult>(`/api/projects/${project.project.id}/tasks/import`, {
        token,
        repos,
        workflow_id: workflowId ? Number(workflowId) : null,
        skip_if_imported: summary?.already_imported ? skipIfImported : undefined,
      });
      void qc.invalidateQueries();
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
        aria-label="Import task file"
        hidden
        onChange={e => {
          const f = e.target.files?.[0];
          if (f) void pick(f);
          e.target.value = '';
        }}
      />
      <Button
        size="sm"
        disabled={busy}
        onClick={() => inputRef.current?.click()}
        title="Import a task exported from another Friday"
      >
        <Upload size={12} /> Import task
      </Button>

      <Modal open={!!summary} onClose={close} title="Import this task?" width={560}>
        {summary && (
          <div className="space-y-3.5">
            <div className="border border-bord rounded-lg p-3">
              <div className="text-[14px] font-medium text-ink-strong">{summary.title}</div>
              <div className="text-[12.5px] text-muted mt-1">
                {summary.priority}
                {summary.labels.length > 0 && ` · ${summary.labels.join(', ')}`}
                {summary.subtasks > 0 && ` · ${summary.subtasks} subtask${summary.subtasks === 1 ? '' : 's'}`}
                {summary.plans > 0 && ` · ${summary.plans} plan${summary.plans === 1 ? '' : 's'}`}
                {summary.runs > 0 && ` · ${summary.runs} past run${summary.runs === 1 ? '' : 's'}`}
                {summary.attachments > 0 && ` · ${summary.attachments} file${summary.attachments === 1 ? '' : 's'}`}
              </div>
            </div>

            {summary.already_imported && (
              <div className="border border-bord rounded-lg p-3 bg-panel2 space-y-2">
                <div className="text-[12.5px] text-ink">
                  Already imported as <b>{summary.already_imported.display}</b>. Importing again writes a second,
                  separate task instead of updating that one.
                </div>
                <Select
                  aria-label="How to handle the existing import"
                  className="w-full"
                  value={skipIfImported ? 'skip' : 'new'}
                  onChange={e => setSkipIfImported(e.target.value === 'skip')}
                >
                  <option value="skip">Skip, keep the existing task</option>
                  <option value="new">Import again as a new task</option>
                </Select>
              </div>
            )}

            {/* Ids mean nothing across instances, so every repo the export named is
                matched by name and confirmed here rather than guessed at silently. */}
            {summary.repos_hint.length > 0 ? (
              summary.repos_hint.map(name => (
                <RepoSelect
                  key={name}
                  label={`Repository for "${name}"`}
                  hint={`It came from a repo called "${name}".`}
                  value={repoIds[name] ?? ''}
                  repos={project.repos}
                  onChange={v => setRepoIds(prev => ({ ...prev, [name]: v }))}
                />
              ))
            ) : (
              <RepoSelect
                label="Repository here"
                hint="It was not tied to a repository."
                value={repoIds[''] ?? ''}
                repos={project.repos}
                onChange={v => setRepoIds(prev => ({ ...prev, '': v }))}
              />
            )}

            <Field
              label="Workflow here"
              hint={summary.workflow_hint ? `It used "${summary.workflow_hint}".` : 'No workflow was set.'}
            >
              <Select className="w-full" value={workflowId} onChange={e => setWorkflowId(e.target.value)}>
                <option value="">Decide when it runs</option>
                {project.workflows.map(w => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </Select>
            </Field>

            {(summary.docs.create.length > 0 || summary.docs.existing.length > 0) && (
              <p className="text-[12px] text-faint leading-relaxed">
                Documents:{' '}
                {[
                  summary.docs.create.length > 0 &&
                    `will create ${summary.docs.create.map(s => `@doc:${s}`).join(', ')}`,
                  summary.docs.existing.length > 0 &&
                    `already here: ${summary.docs.existing.map(s => `@doc:${s}`).join(', ')}`,
                ]
                  .filter(Boolean)
                  .join('; ')}
              </p>
            )}

            <p className="text-[12px] text-faint leading-relaxed">
              Open work lands in Backlog; a task that was done stays done. Its branch, worktree and pull request belong
              to the Friday it came from, so the history travels as notes rather than as runs this machine can claim.
            </p>

            <div className="flex justify-end gap-2 pt-1">
              <Button onClick={close}>Cancel</Button>
              <Button variant="primary" disabled={busy} onClick={() => void confirm()}>
                {busy ? 'Importing...' : 'Import'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <ImportResult
        open={result != null}
        onClose={() => setResult(null)}
        title={result?.skipped ? 'Skipped' : 'Imported'}
        summary={
          result && (
            <div className="space-y-1">
              <div className="text-[13px] text-ink">
                {result.skipped ? (
                  <>
                    <b>{result.title}</b> is already here as {result.display}. Nothing was written.
                  </>
                ) : (
                  <>
                    <b>{result.title}</b> is now {result.display}, {result.status === 'done' ? 'done' : 'in Backlog'}.
                  </>
                )}
              </div>
              {!result.skipped && createdLine(result.created) && (
                <div className="text-[12px] text-muted">{createdLine(result.created)}</div>
              )}
            </div>
          )
        }
        notes={result?.notes ?? []}
        primary={
          result && onOpenTask
            ? {
                label: 'Open task',
                onClick: () => {
                  onOpenTask(result.task_id);
                  setResult(null);
                },
              }
            : undefined
        }
      />
    </>
  );
}
