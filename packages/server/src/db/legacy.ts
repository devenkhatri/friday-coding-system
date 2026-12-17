import fs from 'node:fs';
import { LEGACY_STATE } from '../env.js';
import { nowIso } from '../util.js';
import { log } from '../log.js';
import { insert, getSetting, setSetting } from './helpers.js';

// ---------- one-time migration from the PoC JSON store ----------

// The shape of data/state.json as the PoC wrote it. Everything past the ids is
// optional: the file is read once from an install that predates the database, so
// it is described rather than validated, and each field falls back below.
interface LegacyProject {
  id: number;
  name: string;
  created_at?: string;
}
interface LegacyRepo {
  id: number;
  project_id: number;
  name: string;
  path: string;
  default_branch?: string;
  has_remote?: boolean | number;
  created_at?: string;
}
interface LegacyTask {
  id: number;
  project_id: number;
  title: string;
  description?: string;
  status?: string;
  priority?: string;
  created_at?: string;
  updated_at?: string | null;
}
interface LegacyComment {
  task_id: number;
  author?: string;
  body?: string;
  created_at?: string;
}
interface LegacyRun {
  id: number;
  task_id: number;
  project_id: number;
  repo_id: number;
  workflow?: string;
  workflow_def?: unknown;
  status?: string;
  stage_index?: number;
  stages?: unknown;
  branch?: string;
  worktree?: string;
  base_branch?: string | null;
  pr_url?: string | null;
  cost_usd?: number;
  error?: string | null;
  started_at?: string;
  finished_at?: string | null;
}
interface LegacyQuestion {
  task_id: number;
  run_id: number;
  stage_id?: string;
  stage_index?: number;
  kind?: string;
  question?: string;
  options?: unknown;
  context?: string;
  answer?: string | null;
  created_at?: string;
  answered_at?: string | null;
}
interface LegacyState {
  projects?: LegacyProject[];
  repos?: LegacyRepo[];
  tasks?: LegacyTask[];
  comments?: LegacyComment[];
  runs?: LegacyRun[];
  questions?: LegacyQuestion[];
}

export function migrateLegacyState(): void {
  if (getSetting('legacy_migrated')) return;
  if (!fs.existsSync(LEGACY_STATE)) {
    setSetting('legacy_migrated', 'empty');
    return;
  }
  const state = JSON.parse(fs.readFileSync(LEGACY_STATE, 'utf8')) as LegacyState;
  const now = nowIso();

  const projectIds = new Map<number, number>();
  for (const p of state.projects ?? []) {
    const id = insert('projects', { name: p.name, dir: p.name, created_by: null, created_at: p.created_at ?? now });
    projectIds.set(p.id, id);
  }
  const repoIds = new Map<number, number>();
  for (const r of state.repos ?? []) {
    const id = insert('repos', {
      project_id: projectIds.get(r.project_id),
      name: r.name,
      path: r.path,
      default_branch: r.default_branch ?? 'main',
      has_remote: r.has_remote ? 1 : 0,
      created_at: r.created_at ?? now,
    });
    repoIds.set(r.id, id);
  }
  const taskIds = new Map<number, number>();
  let pos = 0;
  for (const t of state.tasks ?? []) {
    // Writes tasks.description directly rather than through services/spec.ts: this is a
    // one-time import of the pre-database PoC store, running inside db.ts itself before
    // any service module is wired up, and the PoC never had spec history to preserve.
    // The lazy v1 backfill in spec.record() gives each of these tasks a truthful v1
    // (this very text) the first time anyone edits it after the migration.
    const id = insert('tasks', {
      project_id: projectIds.get(t.project_id),
      parent_id: null,
      title: t.title,
      description: t.description ?? '',
      status: t.status ?? 'backlog',
      priority: t.priority ?? 'P2',
      assignee_id: null,
      position: (pos += 1000),
      created_by: null,
      created_at: t.created_at ?? now,
      updated_at: t.updated_at ?? null,
    });
    taskIds.set(t.id, id);
  }
  for (const c of state.comments ?? []) {
    if (!taskIds.has(c.task_id)) continue;
    insert('comments', {
      task_id: taskIds.get(c.task_id),
      kind: c.author === 'friday' ? 'friday' : 'user',
      user_id: null,
      body: c.body ?? '',
      created_at: c.created_at ?? now,
    });
  }
  const runIds = new Map<number, number>();
  for (const r of state.runs ?? []) {
    if (!taskIds.has(r.task_id)) continue;
    const id = insert('runs', {
      task_id: taskIds.get(r.task_id),
      project_id: projectIds.get(r.project_id) ?? 0,
      repo_id: repoIds.get(r.repo_id) ?? 0,
      workflow_id: null,
      workflow_name: r.workflow ?? 'Unknown',
      workflow_def: JSON.stringify(r.workflow_def ?? {}),
      status: r.status ?? 'done',
      stage_index: r.stage_index ?? 0,
      stages: JSON.stringify(r.stages ?? []),
      branch: r.branch ?? '',
      worktree: r.worktree ?? '',
      base_branch: r.base_branch ?? null,
      pr_url: r.pr_url ?? null,
      cost_usd: r.cost_usd ?? 0,
      error: r.error ?? null,
      started_by: null,
      started_at: r.started_at ?? now,
      finished_at: r.finished_at ?? null,
    });
    runIds.set(r.id, id);
  }
  for (const q of state.questions ?? []) {
    if (!taskIds.has(q.task_id) || !runIds.has(q.run_id)) continue;
    insert('questions', {
      task_id: taskIds.get(q.task_id),
      run_id: runIds.get(q.run_id),
      stage_id: q.stage_id ?? '',
      stage_index: q.stage_index ?? 0,
      kind: q.kind ?? 'agent',
      question: q.question ?? '',
      options: JSON.stringify(q.options ?? []),
      context: q.context ?? '',
      answer: q.answer ?? null,
      answered_by: null,
      created_at: q.created_at ?? now,
      answered_at: q.answered_at ?? null,
    });
  }
  fs.renameSync(LEGACY_STATE, LEGACY_STATE + '.migrated');
  setSetting('legacy_migrated', now);
  log.info(`Migrated PoC data: ${projectIds.size} project(s), ${taskIds.size} task(s), ${runIds.size} run(s).`);
}
