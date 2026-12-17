import { one, many, parseJson } from '../../db.js';
import type { ProjectRow, RepoRow, LabelRow, WorkflowRow, TaskRow, LessonRow } from '../../db/rows.js';
import type { VerificationSettings } from '@friday/shared';
import * as docs from '../docs.js';
import * as memory from '../memory.js';
import { isRepoRole, repoConsumes } from '../repos.js';
import { workflowToYaml, type WorkflowDef } from '../../workflow-schema.js';
import { nowIso, HttpError } from '../../util.js';
import { PROJECT_FORMAT, MAX_EXPORT_BYTES, instanceId } from './bundle.js';
import { exportTask } from './task.js';
import { FileBudget } from './limits.js';
import { projectFilename } from './filename.js';

// A whole project, out.

// Which top-level tasks travel with the project: every one, only the open
// ones, only the done ones, or none at all (settings and memory still travel
// either way). Subtasks always follow their own parent, so this only filters
// the top-level query.
export type ProjectExportTaskFilter = 'all' | 'open' | 'done' | 'none';

export interface ProjectExportResult {
  payload: Record<string, unknown>;
  filename: string;
}

export function exportProject(
  projectId: number,
  opts: { tasks?: ProjectExportTaskFilter; budget?: FileBudget } = {},
): ProjectExportResult {
  const budget = opts.budget ?? new FileBudget();
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId);
  if (!project) throw new HttpError(404, 'project not found');

  const defaultRepoName = project.default_repo_id
    ? (one<Pick<RepoRow, 'name'>>('SELECT name FROM repos WHERE id = ?', project.default_repo_id)?.name ?? null)
    : null;

  const repoRows = many<
    Pick<
      RepoRow,
      | 'id'
      | 'name'
      | 'path'
      | 'full_name'
      | 'clone_url'
      | 'default_branch'
      | 'source'
      | 'role'
      | 'consumes'
      | 'role_source'
    >
  >(
    'SELECT id, name, path, full_name, clone_url, default_branch, source, role, consumes, role_source FROM repos WHERE project_id = ? ORDER BY name',
    projectId,
  );
  // consumes travels as the repository's own name rather than its id, same as
  // every other cross-instance reference in this format - an id from the
  // exporting instance means nothing on the one that reads it back.
  const repoNameById = new Map(repoRows.map(r => [r.id, r.name]));

  const payload: Record<string, unknown> = {
    format: PROJECT_FORMAT,
    exported_at: nowIso(),
    // Who this came from and what it was there - a task import checks its own
    // origin the same way; a project import creates a brand-new project, so
    // nothing here can ever match one of its own tasks against it.
    origin: { instance: instanceId(), id: projectId, exported_at: nowIso() },
    project: {
      name: project.name,
      prefix: project.prefix ?? null,
      auto_run: !!project.auto_run,
      max_concurrent: project.max_concurrent ?? 2,
      max_run_cost: project.max_run_cost ?? 0,
      auto_approve_plans: !!project.auto_approve_plans,
      verification: parseJson<VerificationSettings | null>(project.verification, null),
      mcp: parseJson<Record<string, unknown> | null>(project.mcp, null),
      default_repo: defaultRepoName,
      // Deliberately not exported: root_path and github_account are facts about one
      // machine, and carrying them would point a fresh import at folders and
      // accounts that do not exist there.
    },
    // Repos travel as references. Contents stay where they are: an export that
    // dragged every checkout along would be measured in gigabytes and would still
    // be a worse copy than a clone.
    repos: repoRows.map(r => ({
      name: r.name,
      full_name: r.full_name ?? null,
      clone_url: r.clone_url ?? null,
      default_branch: r.default_branch,
      source: r.source,
      // The path is where it lived on the machine it came from; kept only so a
      // human importing it can recognise which checkout was meant.
      original_path: r.path,
      role: isRepoRole(r.role) ? r.role : null,
      role_source: r.role_source === 'set' ? 'set' : 'proposed',
      consumes: repoConsumes(r)
        .map(id => repoNameById.get(id))
        .filter((name): name is string => !!name),
    })),
    labels: many<Pick<LabelRow, 'name' | 'color'>>(
      'SELECT name, color FROM labels WHERE project_id = ? ORDER BY name',
      projectId,
    ),
    workflows: many<Pick<WorkflowRow, 'name' | 'description' | 'definition' | 'source'>>(
      'SELECT name, description, definition, source FROM workflows WHERE project_id = ? ORDER BY name',
      projectId,
    ).map(w => ({
      name: w.name,
      description: w.description,
      source: w.source,
      yaml: workflowToYaml(parseJson<WorkflowDef>(w.definition, {} as WorkflowDef)),
    })),
    // Only this project's own memory tier: the global and system tiers belong to
    // the machine, not to the project, and travelling them would overwrite the
    // receiving instance's own judgement with the sender's.
    memory: { project: memory.listFiles('project', project) },
    // Documents travel whole: the slug is the reference key task text uses, so
    // it is kept exactly, and the bytes ride as base64 like task attachments.
    // A file that does not fit the bundle's budget still travels as an entry, marked
    // omitted, so nothing disappears without a word.
    docs: docs.list(projectId).map(d => ({
      slug: d.slug,
      title: d.title,
      description: d.description,
      // The kind travels; the umbrella it was broken down into cannot, so
      // an imported plan lands unconverted on the far side.
      kind: d.kind,
      part: d.part,
      filename: d.filename,
      media_type: d.media_type,
      created_at: d.created_at,
      ...budget.inline(`document @doc:${d.slug}`, docs.byteSize(d), () => docs.readBytes(d)),
    })),
    // times_injected and times_applied are left out on purpose: they are this
    // instance's own history of how often a prompt carried the lesson and how
    // often a stage said it followed it, not knowledge that is portable to
    // another instance's runs.
    lessons: many<
      Pick<
        LessonRow,
        | 'tier'
        | 'situation'
        | 'symptom'
        | 'rule'
        | 'scope'
        | 'provenance'
        | 'confidence'
        | 'status'
        | 'category'
        | 'created_at'
        | 'updated_at'
      >
    >(
      `SELECT tier, situation, symptom, rule, scope, provenance, confidence, status, category, created_at, updated_at
       FROM lessons WHERE project_id = ?`,
      projectId,
    ),
  };

  const filter = opts.tasks ?? 'all';
  if (filter !== 'none') {
    const statusClause = filter === 'open' ? "AND status != 'done'" : filter === 'done' ? "AND status = 'done'" : '';
    payload.tasks = many<Pick<TaskRow, 'id'>>(
      `SELECT id FROM tasks WHERE project_id = ? AND parent_id IS NULL ${statusClause} ORDER BY id`,
      projectId,
    ).map(t => exportTask(t.id, { budget, skipDocs: true }).payload);
  }

  if (budget.warnings.length) payload.warnings = budget.warnings;

  const size = Buffer.byteLength(JSON.stringify(payload));
  if (size > MAX_EXPORT_BYTES) {
    throw new HttpError(
      413,
      `this project exports to ${Math.round(size / 1024 / 1024)} MB, over the ${MAX_EXPORT_BYTES / 1024 / 1024} MB limit. Export without tasks, or clear old evidence.`,
    );
  }
  return { payload, filename: projectFilename(project.name) };
}
