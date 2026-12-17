import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, type Repo } from '../../api';
import { BrowseButton } from '../../components/FolderPicker';
import { Button, Field, Input, Modal, toastError, useToast } from '../../ui';

export function ReferenceModal({
  projectId,
  repo,
  onClose,
}: {
  projectId: string;
  repo: Repo | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async (next: string) => {
    setBusy(true);
    try {
      const res = await api.put<{ warning: string | null }>(`/api/projects/${projectId}/repos/${repo!.id}/reference`, {
        path: next,
      });
      await qc.invalidateQueries();
      toast(
        res.warning ?? (next ? 'Reference path set' : 'Reference cleared; the project folder is used again'),
        res.warning ? 'error' : undefined,
      );
      onClose();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={!!repo} onClose={onClose} title={repo ? `Reference path for ${repo.name}` : ''} width={520}>
      {repo && (
        <div className="space-y-3.5">
          <Field
            label="Existing clone on this machine"
            hint="Must be a git repository. Friday updates it where it is and never clones this repo into the project folder."
          >
            <div className="flex gap-2">
              <Input
                autoFocus
                value={value}
                onChange={e => setValue(e.target.value)}
                placeholder={repo.is_reference ? repo.path : 'C:\\code\\existing-clone'}
                className="font-mono text-[12px]"
              />
              <BrowseButton
                value={value || repo.path}
                title={`Choose the existing clone of ${repo.name}`}
                onPick={setValue}
              />
            </div>
          </Field>
          <div className="flex justify-end gap-2 pt-1">
            {!!repo.is_reference && (
              <Button variant="ghost" disabled={busy} onClick={() => void save('')}>
                Clear reference
              </Button>
            )}
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={busy || !value.trim()} onClick={() => void save(value.trim())}>
              Save
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
