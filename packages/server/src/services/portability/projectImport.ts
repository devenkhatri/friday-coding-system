import { one, insert, update, transaction, parseJson } from '../../db.js';
import type { ProjectRow, WorkflowRow } from '../../db/rows.js';
import type { ProjectImportPreview, ProjectImportResult } from '@friday/shared';
import * as docs from '../docs.js';
import * as memory from '../memory.js';
import * as memoryImport from '../memoryImport.js';
import { isRepoRole } from '../repos.js';
import { classify, isCategory } from '../learning/categories.js';
import { workflowFromYaml } from '../../workflow-schema.js';
import { projectDir } from '../../env.js';
import { nowIso, errorMessage, HttpError } from '../../util.js';
import { assertProjectBundle, isRecord, str, taskOf, repoNamesOf } from './bundle.js';
import { omittedNote } from './limits.js';
import { importTask } from './task.js';

export function describeProjectImport(payload: unknown): ProjectImportPreview {
  const bundle = assertProjectBundle(payload);
  const project = isRecord(bundle.project) ? bundle.project : {};
  const memoryTiers = isRecord(bundle.memory) ? bundle.memory : {};
  const repos: unknown[] = Array.isArray(bundle.repos) ? bundle.repos : [];
  const workflows: unknown[] = Array.isArray(bundle.workflows) ? bundle.workflows : [];
  const labels: unknown[] = Array.isArray(bundle.labels) ? bundle.labels : [];
  const tasks: unknown[] = Array.isArray(bundle.tasks) ? bundle.tasks : [];
  const bundleDocs: unknown[] = Array.isArray(bundle.docs) ? bundle.docs : [];
  const name = str(project.name, 'Imported project');
  return {
    name,
    repos: repos.map(r => str(isRecord(r) ? r.name : undefined)),
    workflows: workflows.map(w => str(isRecord(w) ? w.name : undefined)),
    labels: labels.length,
    tasks: tasks.length,
    memory_files: Object.values(memoryTiers).reduce(
      (n: number, files: unknown) => n + (Array.isArray(files) ? files.length : 0),
      0,
    ),
    docs: bundleDocs.length,
    // Checked so the confirm dialog can pre-fill a free name instead of letting
    // the first Import click fail on a name this instance already has.
    name_taken: !!one('SELECT id FROM projects WHERE lower(name) = lower(?)', name),
  };
}

// A dependency edge between two of a bundle's own tasks, resolved once every
// task in the bundle has landed and has a real id on this side.
interface PendingDeps {
  taskId: number;
  title: string;
  dependsOn: Array<{ key: string; reason: string }>;
}

// A single-task import has no sibling tasks to point at, so importTask just
// notes an edge instead of resolving it - see its "its N dependency link(s)
// point at tasks that are not in this file" note. A project import can
// resolve those edges itself, so that per-task note is dropped here rather
// than shown twice (once per task, once as this function's own summary).
function isUnresolvedDepNote(note: string): boolean {
  return note.startsWith('its ') && note.includes('dependency link(s)');
}

function dependsOnOf(taskPayload: unknown): Array<{ key: string; reason: string }> {
  const raw: unknown[] = isRecord(taskPayload) && Array.isArray(taskPayload.depends_on) ? taskPayload.depends_on : [];
  return raw
    .map(d => (isRecord(d) ? { key: str(d.key), reason: str(d.reason) } : { key: '', reason: '' }))
    .filter(d => d.key);
}

// An object the bundle wrote as JSON (verification, mcp): kept only when it is
// still shaped like one on the way back in. Neither field is validated more
// deeply than that - both are stored as opaque JSON and read leniently by the
// services that use them.
function jsonFieldOrNull(raw: unknown): string | null {
  return isRecord(raw) && !Array.isArray(raw) ? JSON.stringify(raw) : null;
}

// Rebuild the project. Repos are recorded but never cloned: the person importing
// chooses where their checkouts live, the same as creating a project by hand.
export function importProject(
  payload: unknown,
  userId: number,
  // `skip_if_imported` is threaded through to every task import even though a
  // project import can never match one of its own bundle's tasks - it always
  // creates a brand-new project, which by definition has no task with a
  // matching origin yet. It is meaningful once an import can merge into an
  // existing project rather than always creating one; the option exists here
  // now so that later change does not have to touch this signature again.
  opts: { name?: string; rootPath?: string | null; skip_if_imported?: boolean },
): ProjectImportResult {
  const bundle = assertProjectBundle(payload);
  const bundleProject = isRecord(bundle.project) ? bundle.project : {};
  const wanted = (opts.name ?? (bundleProject.name ? str(bundleProject.name) : '')).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,40}$/.test(wanted))
    throw new HttpError(400, 'project name must be 1-40 chars: letters, digits, spaces, - or _');
  if (one('SELECT id FROM projects WHERE lower(name) = lower(?)', wanted)) {
    throw new HttpError(400, `a project called "${wanted}" already exists here; import under a different name`);
  }

  return transaction(() => {
    const notes: string[] = [];
    const projectId = insert('projects', {
      name: wanted,
      dir: wanted,
      root_path: opts.rootPath ?? null,
      prefix: bundleProject.prefix ? str(bundleProject.prefix) : null,
      auto_run: bundleProject.auto_run ? 1 : 0,
      max_concurrent: Number(bundleProject.max_concurrent ?? 2),
      max_run_cost: Number(bundleProject.max_run_cost ?? 0),
      auto_approve_plans: bundleProject.auto_approve_plans ? 1 : 0,
      verification: jsonFieldOrNull(bundleProject.verification),
      mcp: jsonFieldOrNull(bundleProject.mcp),
      created_by: userId,
      created_at: nowIso(),
    });
    insert('project_members', { project_id: projectId, user_id: userId, role: 'admin' });

    const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId)!;
    memory.ensureProjectMemory(project);

    let labelsCreated = 0;
    const bundleLabels: unknown[] = Array.isArray(bundle.labels) ? bundle.labels : [];
    for (const rawItem of bundleLabels) {
      const raw = isRecord(rawItem) ? rawItem : {};
      const name = str(raw.name).trim().slice(0, 24);
      if (!name || one('SELECT id FROM labels WHERE project_id = ? AND name = ?', projectId, name)) continue;
      insert('labels', {
        project_id: projectId,
        name,
        color: /^#[0-9a-fA-F]{6}$/.test(str(raw.color)) ? str(raw.color) : '#6e8bff',
      });
      labelsCreated++;
    }

    let workflowsCreated = 0;
    const bundleWorkflows: unknown[] = Array.isArray(bundle.workflows) ? bundle.workflows : [];
    for (const rawItem of bundleWorkflows) {
      const raw = isRecord(rawItem) ? rawItem : {};
      try {
        const def = workflowFromYaml(str(raw.yaml));
        if (one('SELECT id FROM workflows WHERE project_id = ? AND name = ?', projectId, def.name)) continue;
        insert('workflows', {
          project_id: projectId,
          name: def.name,
          description: def.description,
          definition: JSON.stringify(def),
          source: raw.source === 'builtin' ? 'builtin' : 'custom',
          origin_id: null,
          created_by: userId,
          created_at: nowIso(),
          updated_at: null,
        });
        workflowsCreated++;
      } catch (err) {
        notes.push(`workflow "${str(raw.name, '?')}" could not be imported: ${errorMessage(err)}`);
      }
    }

    // Repos are registered by name with no path: nothing on this machine is at the
    // exporting machine's path, so they are listed as needing a checkout rather than
    // silently pointing at a folder that is not there.
    const repoIdByName = new Map<string, number>();
    // consumes travelled as names (Phase 1a: ids never cross instances), and a
    // repo can consume a sibling that has not been inserted yet since both
    // arrive in the same array ordered by name - resolved in a second pass
    // below, once every repo in the bundle has a real id here.
    const pendingConsumes: Array<{ id: number; names: string[] }> = [];
    const bundleRepos: unknown[] = Array.isArray(bundle.repos) ? bundle.repos : [];
    for (const rawItem of bundleRepos) {
      const raw = isRecord(rawItem) ? rawItem : {};
      const name = str(raw.name).trim();
      if (!name || one('SELECT id FROM repos WHERE project_id = ? AND name = ?', projectId, name)) continue;
      const id = insert('repos', {
        project_id: projectId,
        name,
        path: projectDir(project) + '/' + name,
        full_name: raw.full_name ? str(raw.full_name) : null,
        clone_url: raw.clone_url ? str(raw.clone_url) : null,
        source: raw.source === 'github' ? 'github' : 'local',
        default_branch: str(raw.default_branch, 'main'),
        has_remote: raw.clone_url ? 1 : 0,
        is_reference: 0,
        last_synced_at: null,
        role: isRepoRole(raw.role) ? raw.role : null,
        consumes: '[]',
        role_source: raw.role_source === 'set' ? 'set' : 'proposed',
        created_at: nowIso(),
      });
      repoIdByName.set(name.toLowerCase(), id);
      const consumesNames: unknown[] = Array.isArray(raw.consumes) ? raw.consumes : [];
      const names = consumesNames.map(n => str(n)).filter(Boolean);
      if (names.length) pendingConsumes.push({ id, names });
    }
    if (repoIdByName.size) notes.push('each repo still needs its checkout - sync them from Project settings');
    // Now that every repo in the bundle has a real id here, resolve each one's
    // consumes edges by name - a name that does not resolve belonged to a repo
    // that was skipped above (already registered under that name) or was simply
    // not part of this bundle, and is silently dropped rather than failing the
    // import over an edge that is no longer meaningful.
    for (const pending of pendingConsumes) {
      const ids = pending.names
        .map(n => repoIdByName.get(n.toLowerCase()))
        .filter((id): id is number => id !== undefined);
      if (ids.length) update('repos', pending.id, { consumes: JSON.stringify(ids) });
    }

    // The repo a new task starts on here, matched by the name it left with -
    // its id on the exporting instance means nothing on this one.
    const defaultRepoName = bundleProject.default_repo ? str(bundleProject.default_repo).trim() : '';
    if (defaultRepoName) {
      const defaultRepoId = repoIdByName.get(defaultRepoName.toLowerCase());
      if (defaultRepoId) update('projects', projectId, { default_repo_id: defaultRepoId });
    }

    // Only the project's own memory tier travels; the global and system tiers
    // belong to the machine this bundle is landing on, and an older bundle that
    // still carries those two keys has them ignored here rather than overwriting
    // this machine's own judgement.
    let memoryFilesWritten = 0;
    const memoryTiers = isRecord(bundle.memory) ? bundle.memory : {};
    const projectFiles: unknown[] = Array.isArray(memoryTiers.project) ? memoryTiers.project : [];
    for (const fileItem of projectFiles) {
      const f = isRecord(fileItem) ? fileItem : {};
      try {
        memory.writeFile('project', project, str(f.name), str(f.content));
        memoryFilesWritten++;
      } catch {
        // A memory file that will not write is not worth failing the import for.
      }
    }
    // The bundle's memory files may carry dated bullets from the source
    // instance's reflection history; fold them into this project's lessons the
    // same way boot does, so they are not silently truncated and never seen
    // again. This is separate from the `lessons` array below: that one carries
    // structured lessons the source instance already extracted, while this
    // reads the markdown that was just written above. Only the project tier:
    // the other two were never written here.
    try {
      memoryImport.importTier('project', project);
    } catch {
      // An import problem must never fail the bundle import.
    }

    // Documents come back under the slug they left with, so a task description that
    // says @doc:<slug> keeps resolving on this side.
    let docsCreated = 0;
    const bundleDocs: unknown[] = Array.isArray(bundle.docs) ? bundle.docs : [];
    for (const rawItem of bundleDocs) {
      const raw = isRecord(rawItem) ? rawItem : {};
      try {
        const data = Buffer.from(str(raw.data_base64), 'base64');
        if (!data.length) {
          const note = omittedNote('document', str(raw.title, str(raw.slug, '?')), raw);
          if (note) notes.push(note);
          continue;
        }
        const slug = str(raw.slug);
        if (slug && docs.bySlug(projectId, slug)) {
          notes.push(`document @doc:${slug} appears twice in the export; the first copy was kept`);
          continue;
        }
        docs.create(projectId, {
          title: str(raw.title, slug || 'Document'),
          description: str(raw.description),
          data,
          filename: str(raw.filename, 'file'),
          mediaType: str(raw.media_type),
          userId,
          slug: slug || undefined,
          kind: raw.kind,
          // An unknown part reads as 'other'; a part on a non-brand kind is dropped.
          part: docs.asBrandPart(raw.kind, raw.part),
        });
        docsCreated++;
      } catch (err) {
        notes.push(`document "${str(raw.title, str(raw.slug, '?'))}" could not be imported: ${errorMessage(err)}`);
      }
    }

    let lessonsCreated = 0;
    const bundleLessons: unknown[] = Array.isArray(bundle.lessons) ? bundle.lessons : [];
    for (const rawItem of bundleLessons) {
      const raw = isRecord(rawItem) ? rawItem : {};
      try {
        const situation = str(raw.situation);
        const rule = str(raw.rule);
        const symptom = str(raw.symptom);
        const scope = typeof raw.scope === 'string' ? raw.scope : JSON.stringify(raw.scope ?? {});
        // The bundle's own category travels if it is one Friday knows; otherwise
        // this classifies it the same way a fresh lesson would (never insert a
        // lesson without a category).
        const category = isCategory(raw.category)
          ? raw.category
          : classify(
              `${situation} ${rule} ${symptom} ${(parseJson<{ keywords?: string[] }>(scope, {}).keywords ?? []).join(' ')}`,
            );
        insert('lessons', {
          project_id: projectId,
          tier: str(raw.tier, 'project'),
          situation,
          symptom,
          rule,
          scope,
          provenance: str(raw.provenance, 'imported'),
          confidence: Number(raw.confidence ?? 0.5),
          status: str(raw.status, 'active'),
          category,
          created_at: str(raw.created_at, nowIso()),
          updated_at: str(raw.updated_at, nowIso()),
        });
        lessonsCreated++;
      } catch {
        /* a lesson is advice, never worth failing an import for */
      }
    }

    let doneCount = 0;
    let backlogCount = 0;
    let skippedCount = 0;
    const taskKeyToId = new Map<string, number>();
    const pendingDeps: PendingDeps[] = [];
    const bundleTasks: unknown[] = Array.isArray(bundle.tasks) ? bundle.tasks : [];
    for (const taskPayload of bundleTasks) {
      try {
        const taskBundle = isRecord(taskPayload) ? taskOf(taskPayload) : {};
        const taskWorkflow = isRecord(taskBundle.workflow) ? taskBundle.workflow : {};
        const wfName = str(taskWorkflow.name);
        const result = importTask(
          projectId,
          taskPayload,
          {
            // Every repo the task (or one of its subtasks) named, mapped by name
            // to a repo already registered above - falling back to task.repo when
            // an older export never wrote task.repos.
            repos: repoNamesOf(taskBundle).map(name => ({
              name,
              repo_id: repoIdByName.get(name.toLowerCase()) ?? null,
            })),
            workflow_id:
              one<Pick<WorkflowRow, 'id'>>(
                'SELECT id FROM workflows WHERE project_id = ? AND lower(name) = lower(?)',
                projectId,
                wfName,
              )?.id ?? null,
            skip_if_imported: opts.skip_if_imported,
            // The project bundle already carried every document any of its
            // tasks reference, and wrote them all above before any task
            // landed - so each task's own copy of those same docs (bundled so
            // a single-task export still stands on its own) is skipped here
            // rather than reporting "already exists" once per task.
            import_docs: false,
          },
          userId,
        );
        // A project import resolves dependency edges itself below, once every
        // task is in, so the per-task "not in this file" note is redundant here.
        notes.push(...result.notes.filter(n => !isUnresolvedDepNote(n)));
        if (result.key) taskKeyToId.set(result.key, result.task_id);
        pendingDeps.push({
          taskId: result.task_id,
          title: str(taskBundle.title, 'a task'),
          dependsOn: dependsOnOf(taskPayload),
        });
        if (result.skipped) skippedCount++;
        else if (str(taskBundle.status) === 'done') doneCount++;
        else backlogCount++;
      } catch (err) {
        notes.push(`a task could not be imported: ${errorMessage(err)}`);
      }
    }
    if (skippedCount) notes.push(`${skippedCount} task(s) skipped: already imported`);

    // Now that every task in the bundle has a real id here, wire up the edges
    // between them. A target key that never resolved belonged to a task that
    // failed to import, or was simply not part of this file.
    let restoredEdges = 0;
    for (const pending of pendingDeps) {
      for (const dep of pending.dependsOn) {
        const targetId = taskKeyToId.get(dep.key);
        if (targetId) {
          insert('task_deps', { task_id: pending.taskId, depends_on_id: targetId, reason: dep.reason });
          restoredEdges++;
        } else {
          notes.push(`a dependency of "${pending.title}" points at a task that did not import`);
        }
      }
    }
    return {
      project_id: projectId,
      name: wanted,
      notes,
      created: {
        tasks: doneCount + backlogCount,
        backlog: backlogCount,
        done: doneCount,
        skipped: skippedCount,
        repos: repoIdByName.size,
        workflows: workflowsCreated,
        labels: labelsCreated,
        docs: docsCreated,
        memory_files: memoryFilesWritten,
        lessons: lessonsCreated,
        edges: restoredEdges,
      },
    };
  });
}
