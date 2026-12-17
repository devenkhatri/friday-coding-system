import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Lock } from 'lucide-react';
import { api, type GithubRepoOption } from '../../api';
import { Badge, Button, Input, Modal, Spinner, toastError, useToast } from '../../ui';

// The picker: every repo the account this user connected to this project can
// reach. Including one clones it into the project folder straight away.
export function RepoPicker({ projectId, open, onClose }: { projectId: string; open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState('');

  const { data, isLoading, error } = useQuery<{ repos: GithubRepoOption[] }>({
    queryKey: ['github-repos', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/github/repos`),
    enabled: open,
  });

  const needle = filter.trim().toLowerCase();
  const repos = (data?.repos ?? []).filter(r => !needle || r.full_name.toLowerCase().includes(needle));

  const include = async (r: GithubRepoOption) => {
    setBusy(r.full_name);
    try {
      const res = await api.post<{ action: string }>(`/api/projects/${projectId}/github/repos`, {
        full_name: r.full_name,
      });
      await qc.invalidateQueries();
      toast(res.action === 'cloned' ? `${r.name} cloned into the project folder` : `${r.name} updated`);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy('');
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Include repositories" width={620}>
      <Input
        autoFocus
        value={filter}
        onChange={e => setFilter(e.target.value)}
        placeholder="Filter by owner or name..."
      />
      <div className="mt-3 max-h-[50vh] overflow-y-auto space-y-1.5">
        {isLoading && (
          <div className="py-6 flex justify-center">
            <Spinner />
          </div>
        )}
        {error && <div className="text-[13px] text-danger">{error.message}</div>}
        {data && repos.length === 0 && <div className="text-[13px] text-faint py-2">No repositories match.</div>}
        {repos.map(r => (
          <div
            key={r.full_name}
            className="flex items-center gap-3 bg-panel2 border border-bord rounded-lg px-3.5 py-2"
          >
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-ink truncate flex items-center gap-1.5">
                {r.full_name}
                {r.private && <Lock size={11} className="text-faint shrink-0" />}
              </div>
              {r.description && <div className="text-[12px] text-faint truncate">{r.description}</div>}
            </div>
            <Badge>{r.default_branch}</Badge>
            {r.included ? (
              <span className="text-[12px] text-ok w-20 text-right">Included</span>
            ) : (
              <Button size="sm" variant="primary" disabled={!!busy} onClick={() => void include(r)} className="w-20">
                {busy === r.full_name ? 'Adding...' : 'Include'}
              </Button>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}
