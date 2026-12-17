import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { one, many, insert, run } from '../db.js';
import type { LabelRow, ProjectRow, RepoRow, UserRow } from '../db/rows.js';
import { DATA_DIR, projectDir } from '../env.js';
import { asRecord, errorMessage, nowIso } from '../util.js';
import { log } from '../log.js';
import * as gitops from './gitops.js';
import * as memoryService from './memory.js';
import { seedBuiltinWorkflows } from './workflowSeeds.js';

// Master data - the projects, repositories, members and labels that describe this
// workspace - is the only thing here that cannot be rebuilt from the code. Runs,
// tickets and transcripts are the record of work; this is the shape of the place
// the work happens in, and it is small enough to keep as a file you can read.
//
// Workflows are already seeded, from packages/server/seed-workflows, and every
// project this file creates gets them. What was missing was everything above the
// workflow: a machine that lost its projects table had no way back but retyping.
//
// The file is create-only on purpose. Seeding is something you do to an empty or
// half-empty database, and a seeder that overwrote live settings would be a worse
// hazard than the one it fixes: it would turn a routine restart into a silent
// rollback of anything changed since the file was written. Where a project already
// exists, the difference is reported and nothing is touched.

export const SEED_FILE = process.env.FRIDAY_SEED_FILE || path.join(DATA_DIR, 'seed.yaml');

export interface SeedRepo {
  name?: string;
  path: string;
  default_branch?: string | null;
  is_reference?: boolean;
}

export interface SeedMember {
  email: string;
  role?: string;
}

export interface SeedLabel {
  name: string;
  color?: string;
}

export interface SeedProject {
  name: string;
  root_path?: string | null;
  prefix?: string | null;
  auto_run?: boolean;
  max_concurrent?: number;
  max_run_cost?: number;
  auto_approve_plans?: boolean;
  github_account?: string | null;
  default_repo?: string | null;
  repos?: SeedRepo[];
  members?: SeedMember[];
  labels?: SeedLabel[];
}

export interface SeedSpec {
  version?: number;
  projects: SeedProject[];
}

export type SeedAction = 'created' | 'present' | 'skipped';

export interface SeedEntry {
  kind: 'project' | 'repo' | 'member' | 'label' | 'workflows';
  name: string;
  action: SeedAction;
  detail?: string;
}

export interface SeedReport {
  file: string | null;
  dryRun: boolean;
  entries: SeedEntry[];
  created: number;
  skipped: number;
}

const bool = (v: unknown, fallback = false): boolean => (v === undefined || v === null ? fallback : Boolean(v));
// YAML is not JSON: a bare `prefix: FRI` is a string but `prefix: 2026` is a
// number, and both are things a person writes into this file by hand. So take
// whatever came out of the parser and render it, rather than insisting on a
// string and silently dropping the ones that are not.
const text = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  // A mapping or a list where a scalar belongs is a mistake in the file, not a
  // value: '[object Object]' would be a worse answer than none at all, and an
  // empty one is what the callers already treat as "not given".
  return '';
};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);

// A seed file people edit by hand will have holes in it, and a hole should cost
// one line of the report rather than the whole run.
export function parseSeedSpec(source: string): SeedSpec {
  const loaded = yaml.load(source);
  if (loaded === null || typeof loaded !== 'object') {
    throw new Error('the seed file is empty or is not a YAML mapping');
  }
  const raw = asRecord(loaded);
  const projects = list(raw.projects);
  if (!projects.length) throw new Error('the seed file lists no projects');
  return {
    version: Number(raw.version ?? 1),
    projects: projects.map((entry, i) => {
      const p = asRecord(entry);
      const name = text(p.name).trim();
      if (!name) throw new Error(`projects[${i}] has no name`);
      return {
        name,
        root_path: p.root_path ? text(p.root_path) : null,
        prefix: p.prefix ? text(p.prefix) : null,
        auto_run: bool(p.auto_run),
        max_concurrent: p.max_concurrent != null ? Number(p.max_concurrent) : 2,
        max_run_cost: p.max_run_cost != null ? Number(p.max_run_cost) : 0,
        auto_approve_plans: bool(p.auto_approve_plans),
        github_account: p.github_account ? text(p.github_account) : null,
        default_repo: p.default_repo ? text(p.default_repo) : null,
        repos: list(p.repos)
          .map(entry => {
            const r = asRecord(entry);
            return {
              path: text(r.path).trim(),
              name: r.name ? text(r.name).trim() : undefined,
              default_branch: r.default_branch ? text(r.default_branch) : null,
              is_reference: bool(r.is_reference),
            } satisfies SeedRepo;
          })
          .filter(r => r.path),
        members: list(p.members)
          .map(entry => {
            const m = asRecord(entry);
            return {
              email: text(m.email).trim().toLowerCase(),
              role: m.role ? text(m.role) : 'member',
            } satisfies SeedMember;
          })
          .filter(m => m.email),
        labels: list(p.labels)
          .map(entry => {
            const l = asRecord(entry);
            return {
              name: text(l.name).trim(),
              color: /^#[0-9a-fA-F]{6}$/.test(text(l.color)) ? text(l.color) : '#6e8bff',
            } satisfies SeedLabel;
          })
          .filter(l => l.name),
      };
    }),
  };
}

export function readSeedFile(file: string = SEED_FILE): SeedSpec | null {
  if (!fs.existsSync(file)) return null;
  return parseSeedSpec(fs.readFileSync(file, 'utf8'));
}

// Fields worth telling the operator about when a project is already here: a seed
// file that disagrees with the database is either out of date or a warning that
// someone changed something by hand, and both are things to look at rather than
// to fix behind their back.
function describeDrift(existing: ProjectRow, want: SeedProject): string | null {
  const diffs: string[] = [];
  const cmp = (label: string, a: unknown, b: unknown) => {
    if (b === null || b === undefined) return;
    if (text(a) !== text(b)) diffs.push(`${label} is ${JSON.stringify(a ?? null)}, seed says ${JSON.stringify(b)}`);
  };
  cmp('root_path', existing.root_path, want.root_path);
  cmp('prefix', existing.prefix, want.prefix);
  cmp('github_account', existing.github_account, want.github_account);
  return diffs.length ? diffs.join('; ') : null;
}

export interface SeedOptions {
  dryRun?: boolean;
  /** Owner for rows that need a creator when the seed file names nobody. */
  fallbackUserId?: number | null;
}

export async function applySeedSpec(spec: SeedSpec, opts: SeedOptions = {}): Promise<SeedReport> {
  const dryRun = opts.dryRun ?? false;
  const entries: SeedEntry[] = [];
  const add = (kind: SeedEntry['kind'], name: string, action: SeedAction, detail?: string) =>
    entries.push({ kind, name, action, detail });

  const userByEmail = (email: string) =>
    one<Pick<UserRow, 'id'>>('SELECT id FROM users WHERE lower(email) = ?', email.toLowerCase());
  const firstOwner = one<Pick<UserRow, 'id'>>(`SELECT id FROM users ORDER BY id LIMIT 1`);
  const fallbackUserId = opts.fallbackUserId ?? firstOwner?.id ?? null;

  for (const want of spec.projects) {
    let project = one<ProjectRow>('SELECT * FROM projects WHERE lower(name) = lower(?)', want.name);
    if (project) {
      add('project', want.name, 'present', describeDrift(project, want) ?? undefined);
    } else if (dryRun) {
      add('project', want.name, 'created', 'would be created');
      // Nothing below can be resolved against a project that does not exist yet,
      // so report the rest as would-be-created and move on rather than guessing
      // at ids that a real run would have assigned.
      for (const r of want.repos ?? [])
        add('repo', r.name ?? path.basename(path.resolve(r.path)), 'created', 'would be created');
      for (const m of want.members ?? []) add('member', `${want.name}/${m.email}`, 'created', 'would be added');
      for (const l of want.labels ?? []) add('label', `${want.name}/${l.name}`, 'created', 'would be created');
      add('workflows', want.name, 'created', 'would be seeded');
      continue;
    } else {
      const id = insert('projects', {
        name: want.name,
        dir: want.name,
        root_path: want.root_path ? path.resolve(want.root_path) : null,
        prefix: want.prefix ?? null,
        auto_run: want.auto_run ? 1 : 0,
        max_concurrent: want.max_concurrent ?? 2,
        max_run_cost: want.max_run_cost ?? 0,
        auto_approve_plans: want.auto_approve_plans ? 1 : 0,
        github_account: want.github_account ?? null,
        created_by: fallbackUserId,
        created_at: nowIso(),
      });
      project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', id)!;
      fs.mkdirSync(projectDir(project), { recursive: true });
      memoryService.ensureProjectMemory(project);
      seedBuiltinWorkflows(project.id, fallbackUserId);
      add('project', want.name, 'created');
      add('workflows', want.name, 'created', 'builtin workflows seeded');
    }

    // ---------- members ----------
    for (const m of want.members ?? []) {
      const label = `${want.name}/${m.email}`;
      const user = userByEmail(m.email);
      if (!user) {
        add('member', label, 'skipped', 'no user with that email; create the account first');
        continue;
      }
      if (one('SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?', project.id, user.id)) {
        add('member', label, 'present');
        continue;
      }
      if (!dryRun) insert('project_members', { project_id: project.id, user_id: user.id, role: m.role ?? 'member' });
      add('member', label, 'created');
    }
    // A project nobody belongs to is invisible in the UI, so an unclaimed one
    // falls to the first account rather than being seeded out of reach.
    if (fallbackUserId && !one('SELECT 1 FROM project_members WHERE project_id = ?', project.id)) {
      if (!dryRun) insert('project_members', { project_id: project.id, user_id: fallbackUserId, role: 'admin' });
      add(
        'member',
        `${want.name}/#${fallbackUserId}`,
        'created',
        'no members listed; the first account was made admin',
      );
    }

    // ---------- repos ----------
    for (const r of want.repos ?? []) {
      const resolved = path.resolve(r.path);
      const name = r.name ?? path.basename(resolved);
      const label = `${want.name}/${name}`;
      if (one('SELECT 1 FROM repos WHERE project_id = ? AND name = ?', project.id, name)) {
        add('repo', label, 'present');
        continue;
      }
      // A path that is not a checkout is the ordinary case on a fresh machine,
      // and it is not a failure of the seed: the row is skipped with the path so
      // the reader knows exactly which clone is missing.
      if (!(await gitops.isGitRepo(resolved))) {
        add('repo', label, 'skipped', `${resolved} is not a git repository - clone it, then seed again`);
        continue;
      }
      if (!dryRun) {
        insert('repos', {
          project_id: project.id,
          name,
          path: resolved,
          default_branch: r.default_branch ?? (await gitops.defaultBranch(resolved)),
          has_remote: (await gitops.hasRemote(resolved)) ? 1 : 0,
          is_reference: r.is_reference ? 1 : 0,
          created_at: nowIso(),
        });
      }
      add('repo', label, 'created');
    }

    // ---------- labels ----------
    for (const l of want.labels ?? []) {
      const label = `${want.name}/${l.name}`;
      if (one('SELECT 1 FROM labels WHERE project_id = ? AND lower(name) = lower(?)', project.id, l.name)) {
        add('label', label, 'present');
        continue;
      }
      if (!dryRun) insert('labels', { project_id: project.id, name: l.name, color: l.color ?? '#6e8bff' });
      add('label', label, 'created');
    }

    // ---------- default repo ----------
    if (want.default_repo && !dryRun) {
      const fresh = one<Pick<ProjectRow, 'default_repo_id'>>(
        'SELECT default_repo_id FROM projects WHERE id = ?',
        project.id,
      );
      if (!fresh?.default_repo_id) {
        const repo = one<Pick<RepoRow, 'id'>>(
          'SELECT id FROM repos WHERE project_id = ? AND name = ?',
          project.id,
          want.default_repo,
        );
        if (repo) {
          run('UPDATE projects SET default_repo_id = ? WHERE id = ?', repo.id, project.id);
        }
      }
    }
  }

  return {
    file: null,
    dryRun,
    entries,
    created: entries.filter(e => e.action === 'created').length,
    skipped: entries.filter(e => e.action === 'skipped').length,
  };
}

export async function seedMasterData(file: string = SEED_FILE, opts: SeedOptions = {}): Promise<SeedReport | null> {
  const spec = readSeedFile(file);
  if (!spec) return null;
  const report = await applySeedSpec(spec, opts);
  report.file = file;
  return report;
}

// Called on every boot. A missing file is the normal case and says nothing; a
// broken one is worth a line on the console but must never stop the server, which
// has a whole workspace to serve besides the seed.
export async function seedMasterDataAtStartup(file: string = SEED_FILE): Promise<void> {
  try {
    const report = await seedMasterData(file);
    if (!report) return;
    if (report.created) {
      log.info(`master data seed: ${report.created} row(s) created from ${file}`);
      for (const e of report.entries.filter(x => x.action === 'created')) {
        log.info(`  + ${e.kind} ${e.name}${e.detail ? ` (${e.detail})` : ''}`);
      }
    }
    for (const e of report.entries.filter(x => x.action === 'skipped')) {
      log.warn(`  ! ${e.kind} ${e.name}: ${e.detail}`);
    }
  } catch (err) {
    log.error(`master data seed: ${file} was not applied: ${errorMessage(err)}`);
  }
}

// The other direction, so the file stays true without being retyped: write what
// the database holds now in the shape the seeder reads. This is what makes the
// seed file a usable record rather than a one-off - export after you set the
// workspace up, keep the file, and a wiped database is a restart away from being
// itself again.
export function exportMasterData(): string {
  const projects = many<ProjectRow>('SELECT * FROM projects ORDER BY id').map(p => {
    const repos = many<RepoRow>('SELECT * FROM repos WHERE project_id = ? ORDER BY id', p.id);
    const members = many<{ email: string; role: string }>(
      `SELECT u.email, m.role FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = ? ORDER BY u.id`,
      p.id,
    );
    const labels = many<Pick<LabelRow, 'name' | 'color'>>(
      'SELECT name, color FROM labels WHERE project_id = ? ORDER BY id',
      p.id,
    );
    const out: Record<string, unknown> = { name: p.name };
    if (p.root_path) out.root_path = p.root_path;
    if (p.prefix) out.prefix = p.prefix;
    if (p.auto_run) out.auto_run = true;
    if (p.max_concurrent != null && p.max_concurrent !== 2) out.max_concurrent = p.max_concurrent;
    if (p.max_run_cost) out.max_run_cost = p.max_run_cost;
    if (p.auto_approve_plans) out.auto_approve_plans = true;
    if (p.github_account) out.github_account = p.github_account;
    const def = repos.find(r => r.id === p.default_repo_id);
    if (def) out.default_repo = def.name;
    if (members.length) out.members = members.map(m => ({ email: m.email, role: m.role }));
    if (repos.length) {
      out.repos = repos.map(r => {
        const row: Record<string, unknown> = { name: r.name, path: r.path };
        if (r.default_branch) row.default_branch = r.default_branch;
        if (r.is_reference) row.is_reference = true;
        return row;
      });
    }
    if (labels.length) out.labels = labels.map(l => ({ name: l.name, color: l.color }));
    return out;
  });
  const header = [
    '# Friday master data - the workspace, not the work.',
    '#',
    '# Written by "npm run seed -w @friday/server -- --export" and read at every',
    '# boot. Seeding is create-only: a project already in the database is left',
    '# exactly as it is, and only the difference is reported.',
    '#',
    `# Exported ${nowIso()}`,
    '',
  ].join('\n');
  return header + yaml.dump({ version: 1, projects }, { lineWidth: 120, noRefs: true });
}

export function writeExport(file: string = SEED_FILE): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, exportMasterData());
  return file;
}
