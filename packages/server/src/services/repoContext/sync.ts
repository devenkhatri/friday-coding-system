import { many, one, parseJson, run as dbRun } from '../../db.js';
import type { ProjectRow, RepoContextRow, RepoRow } from '../../db/rows.js';
import type { RepoRole } from '@friday/shared';
import { emitState } from '../../sse.js';
import { errorMessage, HttpError, nowIso, truncate } from '../../util.js';
import * as memory from '../memory.js';
import { isRepoRole } from '../repos.js';
import { scan, toolingSection, type Inventory } from './scan.js';
import { digest, memoryBody, memoryName } from './digest.js';
import { applyRole, inferRole } from './roles.js';
import { manifest, manifestFiles } from './manifest.js';

// syncRepo() and the state a "Refresh repo memory" run reads and writes: the row per
// repository (repo_context), the in-flight set a project is currently being
// synced under, and the status the settings page polls.

const syncing = new Set<number>();

export function getRow(repoId: number): RepoContextRow | null {
  return one<RepoContextRow>('SELECT * FROM repo_context WHERE repo_id = ?', repoId);
}

function appendError(prev: string | null, note: string): string {
  return prev ? `${prev}; ${note}` : note;
}

// One repo, brought up to date: the inventory always; the conventions digest
// only when the conventions changed since the last read; a role proposal only
// when nobody has classified the repository yet; the interface manifest only
// when the files it is read from changed. Each of the three costs an agent
// turn only when it actually runs, and a failure in any one of them is
// recorded in `error` without stopping the other two or failing the sync.
async function syncRepo(project: ProjectRow, repo: RepoRow): Promise<void> {
  const inv = scan(repo.path);
  const prev = getRow(repo.id);
  let text = prev?.digest ?? '';
  let cost = 0;
  let error: string | null = null;
  let digestFailed = false;
  if (inv.conventions_hash !== (prev?.conventions_hash ?? '') || (!text && inv.conventions.length)) {
    try {
      ({ digest: text, cost } = await digest(repo.path, inv, repo.id));
    } catch (err) {
      digestFailed = true;
      error = appendError(error, errorMessage(err));
      text = prev?.digest ?? '';
    }
  }

  // A role nobody has looked at yet gets one guess; a role already on the row -
  // proposed or confirmed - is never revisited by a sync.
  let role: RepoRole | null = isRepoRole(repo.role) ? repo.role : null;
  if (role == null) {
    try {
      const proposal = await inferRole(project, repo);
      applyRole(repo.id, proposal.role, proposal.consumes);
      role = proposal.role;
      cost += proposal.cost;
    } catch (err) {
      error = appendError(error, `role: ${errorMessage(err)}`);
    }
  }

  // The interface manifest, keyed by a hash over the files a role like this
  // one reads from - regenerated only when that hash changes, exactly as the
  // conventions digest is keyed by conventions_hash.
  const files = manifestFiles(repo.path, role);
  let manifestText = prev?.manifest ?? '';
  let manifestHash = prev?.manifest_hash ?? '';
  if (files.hash && (files.hash !== manifestHash || (!manifestText && files.files.length))) {
    try {
      const result = await manifest(repo.path, role!, files.files, repo.id);
      manifestText = result.manifest;
      manifestHash = files.hash;
      cost += result.cost;
    } catch (err) {
      error = appendError(error, `manifest: ${errorMessage(err)}`);
      manifestText = prev?.manifest ?? ''; // manifestHash stays at the previous value, so the next sync retries
    }
  }

  memory.writeFile('project', project, memoryName(repo), memoryBody(repo, inv, text));
  dbRun(
    `INSERT INTO repo_context (repo_id, inventory, digest, fingerprint, conventions_hash, synced_at, cost_usd, error, manifest, manifest_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo_id) DO UPDATE SET inventory = excluded.inventory, digest = excluded.digest, fingerprint = excluded.fingerprint,
       conventions_hash = excluded.conventions_hash, synced_at = excluded.synced_at, cost_usd = repo_context.cost_usd + excluded.cost_usd,
       error = excluded.error, manifest = excluded.manifest, manifest_hash = excluded.manifest_hash`,
    repo.id,
    JSON.stringify(inv),
    text || null,
    inv.fingerprint,
    digestFailed ? (prev?.conventions_hash ?? '') : inv.conventions_hash,
    nowIso(),
    cost,
    error,
    manifestText || null,
    manifestHash,
  );
}

export function isSyncing(projectId: number): boolean {
  return syncing.has(projectId);
}

// The whole project, or one repo of it; answers at once and reports through
// the state stream as each repo lands.
export function startSync(projectId: number, repoId?: number): void {
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId);
  if (!project) throw new HttpError(404, 'project not found');
  if (syncing.has(projectId)) throw new HttpError(400, 'this project is being synced right now');
  const repos = many<RepoRow>(
    repoId
      ? 'SELECT * FROM repos WHERE project_id = ? AND id = ?'
      : 'SELECT * FROM repos WHERE project_id = ? ORDER BY name',
    ...(repoId ? [projectId, repoId] : [projectId]),
  );
  if (!repos.length) throw new HttpError(400, 'this project has no repositories to sync from');
  syncing.add(projectId);
  emitState({ project_id: projectId });
  void (async () => {
    for (const repo of repos) {
      try {
        await syncRepo(project, repo);
      } catch (err) {
        dbRun(
          `INSERT INTO repo_context (repo_id, inventory, digest, fingerprint, conventions_hash, synced_at, cost_usd, error) VALUES (?, '{}', NULL, '', '', ?, 0, ?)
               ON CONFLICT(repo_id) DO UPDATE SET error = excluded.error, synced_at = excluded.synced_at`,
          repo.id,
          nowIso(),
          truncate(errorMessage(err), 400),
        );
      }
      emitState({ project_id: projectId });
    }
  })().finally(() => {
    syncing.delete(projectId);
    emitState({ project_id: projectId });
  });
}

export interface RepoStatus {
  repo_id: number;
  name: string;
  synced_at: string | null;
  stale: boolean;
  error: string | null;
  cost_usd: number;
  inventory: Inventory | null;
  // The row's synced_at once an interface manifest exists for it, else null -
  // docs/product-tasks-plan.md, Phase 1c.
  manifest_at: string | null;
}

// Per repo: what was found, when, and whether the repository changed since.
export function status(projectId: number): { running: boolean; repos: RepoStatus[] } {
  const repos = many<RepoRow>('SELECT * FROM repos WHERE project_id = ? ORDER BY name', projectId);
  return {
    running: syncing.has(projectId),
    repos: repos.map(r => {
      const row = getRow(r.id);
      const inv = row?.inventory ? parseJson<Inventory | null>(row.inventory, null) : null;
      let stale = true;
      if (row?.fingerprint) {
        try {
          stale = scan(r.path).fingerprint !== row.fingerprint;
        } catch {
          stale = true;
        }
      }
      return {
        repo_id: r.id,
        name: r.name,
        synced_at: row?.synced_at ?? null,
        stale,
        error: row?.error ?? null,
        cost_usd: row?.cost_usd ?? 0,
        inventory: inv && inv.fingerprint ? inv : null,
        manifest_at: row?.manifest ? (row.synced_at ?? null) : null,
      };
    }),
  };
}

// What the designers are told about the repositories' Claude setup, capped.
export function toolingForPrompt(projectId: number, maxChars = 6_000): string {
  const parts: string[] = [];
  for (const r of many<RepoRow>('SELECT * FROM repos WHERE project_id = ? ORDER BY name', projectId)) {
    const row = getRow(r.id);
    if (!row?.inventory) continue;
    const inv = parseJson<Inventory | null>(row.inventory, null);
    if (!inv) continue; // an unreadable row is skipped
    const t = toolingSection(inv);
    if (t) parts.push(`## ${r.name}\n${t}`);
  }
  return truncate(parts.join('\n\n'), maxChars);
}
