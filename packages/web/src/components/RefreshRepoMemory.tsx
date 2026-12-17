import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { api } from '../api';
import { Button, toastError, useToast } from '../ui';
import { useRepoContext } from '../hooks';

// "Refresh repo memory": what the repositories already carry for Claude
// (CLAUDE.md, rules, skills, commands, agents, hooks) read into the project
// tier as one synced file per repository. Nothing is pulled from GitHub; the
// clones are read where they are on disk. The dot means a repository changed
// since it was last read, or was never read.
export function RefreshRepoMemory({ projectId, repoCount }: { projectId: number; repoCount: number }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { data } = useRepoContext(projectId, repoCount > 0);
  const running = !!data?.running;
  const changed = (data?.repos ?? []).filter(r => r.stale).length;
  const never = (data?.repos ?? []).filter(r => !r.synced_at).length;
  const refresh = async () => {
    try {
      await api.post(`/api/projects/${projectId}/context/sync`, {});
      toast(`Reading ${repoCount} repositor${repoCount === 1 ? 'y' : 'ies'}: each lands here as it is read`);
      void qc.invalidateQueries({ queryKey: ['context', projectId] });
    } catch (err) {
      toastError(err);
    }
  };
  if (!repoCount) return null;
  const title = running
    ? 'Reading the repositories...'
    : never
      ? `${never === repoCount ? 'The repositories have' : `${never} repositor${never === 1 ? 'y has' : 'ies have'}`} not been read into memory yet`
      : changed
        ? `${changed} repositor${changed === 1 ? 'y' : 'ies'} changed since memory was last refreshed`
        : 'Memory is up to date with the repositories';
  return (
    <Button
      className="relative shrink-0 whitespace-nowrap"
      onClick={() => void refresh()}
      disabled={running}
      title={title}
      aria-label={running ? 'Refreshing repo memory' : 'Refresh repo memory'}
    >
      <RefreshCw size={13} className={`shrink-0 ${running ? 'animate-spin' : ''}`} /> Refresh repo memory
      {!running && (changed > 0 || never > 0) && (
        <span className="w-1.5 h-1.5 rounded-full bg-ember" data-testid="memory-dot" />
      )}
    </Button>
  );
}
