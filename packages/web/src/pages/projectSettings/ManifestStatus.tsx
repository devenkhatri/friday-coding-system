import { type RepoRole } from '../../api';
import { timeAgo } from '../../ui';

// Roles the interface manifest is written for - Phase 1c of docs/product-tasks-plan.md.
// A backend's routes, a client's calls, a library's exported surface: infra and
// other repos have no interface to summarize, so the tab stays quiet for them
// rather than saying "no interface manifest yet" about a repo that will never
// get one.
const MANIFEST_ROLES: RepoRole[] = ['backend', 'web', 'mobile', 'library'];

// A repo's own line in the Repositories tab, beside its digest status: when the
// interface manifest was last written, or that it has not been written yet.
// `manifestAt` is undefined while the project context is still loading (or this
// repo has no context row at all) - nothing worth saying either way, so this
// renders nothing rather than a premature "no interface manifest yet".
export function ManifestStatus({ role, manifestAt }: { role: RepoRole | null; manifestAt: string | null | undefined }) {
  if (!role || !MANIFEST_ROLES.includes(role) || manifestAt === undefined) return null;
  return (
    <div className="text-[11px] text-faint">
      {manifestAt ? `interface manifest ${timeAgo(manifestAt)}` : 'no interface manifest yet'}
    </div>
  );
}
