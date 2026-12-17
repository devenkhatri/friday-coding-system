import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { GitBranch, RefreshCw } from 'lucide-react';
import { api, type RepoHead } from '../api';
import { Select, toastError, useToast } from '../ui';
import { useRepoBranches, useRepoHeads } from '../hooks';

// VS Code's status bar, one line in the window footer while a project is open:
// the branch its repository is sitting on, a way onto another one, and a pull.
// It invents nothing - the branch list, the checkout and the sync are the same
// endpoints and the same permissions Settings > Repositories works through, so
// the two screens can never drift into two different answers.
export function ProjectRepoStatus({ projectId }: { projectId: number }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { data } = useRepoHeads(projectId);
  const [chosen, setChosen] = useState<number | null>(null);
  const [busy, setBusy] = useState<'sync' | 'checkout' | null>(null);
  // Listing branches shells out to git, so it is asked for only once the person
  // reaches for the switcher, not on every render of the row.
  const [wantBranches, setWantBranches] = useState(false);

  const repos = data?.repos ?? [];
  // The project's default repository leads the list, so this opens on the repo
  // new tasks start in until somebody picks another one.
  const head: RepoHead | undefined = repos.find(r => r.repo_id === chosen) ?? repos[0];
  const { data: branchData } = useRepoBranches(projectId, head?.repo_id, wantBranches && !!data?.admin);

  if (!head) return null;

  const refresh = () => qc.invalidateQueries({ queryKey: ['repo-heads', projectId] });

  const checkout = async (branch: string) => {
    if (branch === head.branch) return;
    setBusy('checkout');
    try {
      await api.post(`/api/projects/${projectId}/repos/${head.repo_id}/checkout`, { branch });
      toast(`${head.name} is on ${branch}`);
      void refresh();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(null);
    }
  };

  const sync = async () => {
    setBusy('sync');
    try {
      const res = await api.post<{ action: string }>(`/api/projects/${projectId}/repos/${head.repo_id}/sync`);
      toast(res.action === 'cloned' ? `${head.name} cloned into the project folder` : `${head.name} updated`);
      void refresh();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(null);
    }
  };

  const label = head.branch ? `${head.branch}${head.dirty ? '*' : ''}` : head.cloned ? 'detached' : 'not cloned';
  const branches = branchData?.branches ?? [];
  const canSwitch = !!data?.admin && head.cloned;
  // A repo added by path with no remote has nothing to pull; one included from
  // GitHub always has one, cloned yet or not.
  const canSync = head.has_remote;

  return (
    <div className="flex items-center gap-1 h-6 pl-2.5 pr-1 text-[11.5px] text-muted">
      <GitBranch size={12} className="shrink-0 text-faint" />
      {canSwitch ? (
        <span className="min-w-0 flex-1" onMouseEnter={() => setWantBranches(true)}>
          <Select
            value={head.branch ?? ''}
            onChange={e => void checkout(e.target.value)}
            onOpenChange={open => open && setWantBranches(true)}
            disabled={busy !== null}
            aria-label={`Branch of ${head.name}: switch this working copy onto another one`}
            className="h-6! w-full pl-1! pr-1! bg-transparent! border-transparent! text-[11.5px]! text-muted hover:text-ink"
          >
            {branches.includes(head.branch ?? '') ? null : <option value={head.branch ?? ''}>{label}</option>}
            {branches.map(b => (
              <option key={b} value={b}>
                {b === head.branch ? label : b}
              </option>
            ))}
          </Select>
        </span>
      ) : (
        <span className="min-w-0 flex-1 truncate px-1" title={`${head.name} is on ${label}`}>
          {label}
        </span>
      )}
      {repos.length > 1 && (
        <Select
          value={String(head.repo_id)}
          onChange={e => setChosen(Number(e.target.value))}
          aria-label={`Repository this row shows for this project (${repos.length} in it)`}
          className="h-6! max-w-24 pl-1! pr-1! bg-transparent! border-transparent! text-[11.5px]! text-faint hover:text-ink"
        >
          {repos.map(r => (
            <option key={r.repo_id} value={r.repo_id}>
              {r.name}
            </option>
          ))}
        </Select>
      )}
      <button
        onClick={() => void sync()}
        disabled={busy !== null || !canSync}
        title={
          !canSync
            ? `${head.name} has no remote to pull from`
            : !head.cloned
              ? 'Clone into the project folder'
              : `Pull the latest into ${head.name}`
        }
        aria-label={`Sync ${head.name}`}
        className="shrink-0 w-5 h-5 inline-flex items-center justify-center rounded text-faint hover:text-accent transition-colors disabled:opacity-40 disabled:hover:text-faint"
      >
        <RefreshCw size={11} className={busy === 'sync' ? 'animate-spin' : ''} />
      </button>
    </div>
  );
}
