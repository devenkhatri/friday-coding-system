import { useQueryClient } from '@tanstack/react-query';
import { Map as MapIcon } from 'lucide-react';
import { api, type CodeMapStatus as CodeMapStatusRow, type Repo } from '../../api';
import { Badge, toastError, useToast } from '../../ui';

// docs/code-map-plan.md: the docs/map/ folder a repository keeps about
// itself, refreshed by the PR that changes the code. `row` is this repo's
// entry from useCodeMap - undefined while the project's code map is still
// loading, in which case nothing renders yet (matching the memory badge
// above it). `running` is the project-wide sync flag, not per repo: only one
// generation or refresh runs at a time, the same rule "Refresh repo memory"
// follows.
export function CodeMapStatus({
  projectId,
  repo,
  row,
  running,
  isAdmin,
}: {
  projectId: string;
  repo: Repo;
  row: CodeMapStatusRow | undefined;
  running: boolean;
  isAdmin: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();

  const sync = async () => {
    try {
      await api.post(`/api/projects/${projectId}/code-map/sync`, { repo_id: repo.id });
      toast(row?.present ? `Refreshing the code map for ${repo.name}` : `Generating a code map for ${repo.name}`);
      void qc.invalidateQueries({ queryKey: ['code-map', Number(projectId)] });
    } catch (err) {
      toastError(err);
    }
  };

  return (
    <>
      {mapBadge(row)}
      {isAdmin && (
        <button
          onClick={() => void sync()}
          disabled={running}
          title={
            running
              ? 'A code map is being generated'
              : row?.present
                ? 'Reread the diff since the last sync and rewrite the area files it makes stale'
                : "Read this repository's tree and write a docs/map/ folder describing it"
          }
          aria-label={row?.present ? `Refresh code map for ${repo.name}` : `Generate code map for ${repo.name}`}
          className="text-faint hover:text-accent transition-colors disabled:opacity-40 disabled:hover:text-faint"
        >
          <MapIcon size={14} className={running ? 'animate-pulse' : ''} />
        </button>
      )}
    </>
  );
}

// The priority a repo's row reads in: a missing map beats everything else, a
// push Friday's own catch-up couldn't land beats a generic failure (it is the
// more specific story), and staleness only matters once there is a map that
// synced cleanly.
function mapBadge(row: CodeMapStatusRow | undefined) {
  if (!row) return null;
  if (!row.present) return <Badge>no code map yet</Badge>;
  // Tracked source files no area covers, read live like staleness - where
  // drift hides, since a change there makes nothing stale
  // (docs/code-map-plan.md, round two).
  const uncoveredTitle =
    row.uncovered > 0 ? `${row.uncovered} source file${row.uncovered === 1 ? '' : 's'} no area covers` : undefined;
  const uncoveredBadge =
    row.uncovered >= 10 ? (
      <Badge color="var(--yellow)" soft>
        {row.uncovered} files uncovered
      </Badge>
    ) : null;
  const pushRefused = !row.pushed && !!row.synced_at && !!row.error;
  if (pushRefused) {
    return (
      <span title={row.error ?? undefined}>
        <Badge color="var(--red)" soft>
          map push refused
        </Badge>
      </span>
    );
  }
  if (row.error) {
    return (
      <span title={row.error}>
        <Badge color="var(--red)" soft>
          map failed
        </Badge>
      </span>
    );
  }
  if (row.stale > 0) {
    return (
      <>
        <span title={uncoveredTitle}>
          <Badge color="var(--yellow)" soft>
            {row.stale} area{row.stale === 1 ? '' : 's'} stale
          </Badge>
        </span>
        {uncoveredBadge}
      </>
    );
  }
  return (
    <>
      <span title={uncoveredTitle}>
        <Badge>map current</Badge>
      </span>
      {uncoveredBadge}
    </>
  );
}
