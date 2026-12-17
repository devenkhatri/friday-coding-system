import { api, REPO_ROLES, type Repo, type RepoRole } from '../../api';
import { Badge, Select } from '../../ui';
import { useProjectAct } from './useProjectAct';

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// What part of the product a repository is, and which of its project siblings
// it calls into - Phase 1a of docs/product-tasks-plan.md. Every run reads a
// sibling's role and, once the interface manifests land (Phase 1c), its
// routes or exported calls; the fan-out later in the plan starts a
// repository's runs only after everything it consumes has finished. Admin
// only, saved through the same PATCH the base branch picker already uses; a
// plain member sees the role as text, never a control.
export function RoleAndConsumes({
  projectId,
  repo,
  siblings,
  isAdmin,
}: {
  projectId: string;
  repo: Repo;
  // The project's other repositories - never includes repo itself, since a
  // repository consuming itself would be a cycle of one.
  siblings: Repo[];
  isAdmin: boolean;
}) {
  const act = useProjectAct();

  if (!isAdmin) {
    return <span className="text-[12px] text-faint">{repo.role ? capitalize(repo.role) : 'no role set'}</span>;
  }

  const saveRole = (value: string) => {
    const role = (value || null) as RepoRole | null;
    void act(
      () => api.patch(`/api/projects/${projectId}/repos/${repo.id}`, { role }),
      role ? `${repo.name} is now ${capitalize(role)}` : `${repo.name}'s role was cleared`,
    );
  };

  const toggleConsumes = (siblingId: number, siblingName: string) => {
    const active = repo.consumes.includes(siblingId);
    const consumes = active ? repo.consumes.filter(id => id !== siblingId) : [...repo.consumes, siblingId];
    void act(
      () => api.patch(`/api/projects/${projectId}/repos/${repo.id}`, { consumes }),
      active ? `${repo.name} no longer consumes ${siblingName}` : `${repo.name} now consumes ${siblingName}`,
    );
  };

  return (
    <div className="flex items-center gap-1.5 flex-wrap">
      <Select
        value={repo.role ?? ''}
        onChange={e => saveRole(e.target.value)}
        aria-label={`What part of the product ${repo.name} is`}
        className="h-7! text-[12px] max-w-32"
      >
        <option value="">Not set</option>
        {REPO_ROLES.filter(r => r !== 'video').map(r => (
          <option key={r} value={r}>
            {capitalize(r)}
          </option>
        ))}
      </Select>
      {repo.role && repo.role_source === 'proposed' && (
        <Badge title="Friday proposed this from the repo's manifests; not yet confirmed" className="text-faint">
          Friday's guess
        </Badge>
      )}
      {siblings.length > 0 && (
        <div className="flex items-center gap-1 flex-wrap">
          <span className="text-[11px] text-faint">consumes</span>
          {siblings.map(s => {
            const active = repo.consumes.includes(s.id);
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => toggleConsumes(s.id, s.name)}
                aria-pressed={active}
                className={`inline-flex items-center h-6 px-2 rounded-md text-[11.5px] font-medium border transition-colors ${
                  active ? 'bg-accent text-accent-fg border-accent' : 'bg-panel2 text-muted border-bord hover:text-ink'
                }`}
              >
                {s.name}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
