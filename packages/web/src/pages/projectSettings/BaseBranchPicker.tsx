import { useQueryClient } from '@tanstack/react-query';
import { api, type Repo } from '../../api';
import { Badge, Select, toastError, useToast } from '../../ui';
import { useRepoBranches } from '../../hooks';

// The branch every new task branches from (and its PR targets), chosen from the
// repo's real branches. The list comes from `useRepoBranches`, the same cached
// answer the sidebar's branch switcher reads, so one repo is asked for its refs
// once. Changing it is one PATCH; until the list arrives (or if it cannot be
// read) the row shows the branch as a plain badge.
export function BaseBranchPicker({ projectId, repo }: { projectId: string; repo: Repo }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { data } = useRepoBranches(repo.project_id, repo.id);
  const change = async (branch: string) => {
    if (branch === repo.default_branch) return;
    try {
      await api.patch(`/api/projects/${projectId}/repos/${repo.id}`, { default_branch: branch });
      void qc.invalidateQueries();
      toast(`New task branches start from ${branch}`);
    } catch (err) {
      toastError(err);
    }
  };
  if (!data) return <Badge>{repo.default_branch}</Badge>;
  const branches = data.branches.length ? data.branches : [repo.default_branch];
  return (
    <Select
      value={repo.default_branch}
      onChange={e => void change(e.target.value)}
      aria-label={`Base branch of ${repo.name}: new task branches start from it and their PRs target it`}
      className="h-7! text-[12px] max-w-40"
    >
      {branches.includes(repo.default_branch) ? null : (
        <option value={repo.default_branch}>{repo.default_branch}</option>
      )}
      {branches.map(b => (
        <option key={b} value={b}>
          {b}
        </option>
      ))}
    </Select>
  );
}
