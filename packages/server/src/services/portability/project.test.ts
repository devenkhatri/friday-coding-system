import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { insert, many, one, update } from '../../db.js';
import { makeOwner, makeProject, makeRepo, makeWorkflow, makeTask, cleanupProject } from '../../test/fixtures.js';
import * as docs from '../docs.js';
import * as memory from '../memory.js';
import * as portability from './index.js';

// A project export carries the project's shape - repos and workflows by name,
// memory as files, documents whole - so importing it into a fresh instance
// rebuilds the same project rather than a copy tied to the machine it left.

let ownerId = 0;
let projectId = 0;
let repoId = 0;
let workflowId = 0;
const cleanup: number[] = [];

function seedProject(prefix = 'Project'): number {
  // A short, valid name: makeProject's default embeds a full UUID, which is
  // longer than importProject's 40-char limit on the name it is given.
  const { id } = makeProject({ owner: ownerId, name: `${prefix} ${crypto.randomUUID().slice(0, 8)}` });
  cleanup.push(id);
  return id;
}

beforeEach(() => {
  ownerId = makeOwner().id;
  projectId = seedProject();
  repoId = makeRepo(projectId, { name: 'web' }).id;
  workflowId = makeWorkflow(projectId, { source: 'builtin' }).id;
});

afterEach(() => {
  for (const id of cleanup.splice(0)) cleanupProject(id);
});

function seedTask(): number {
  const { id: taskId } = makeTask(projectId, {
    title: 'Fix the login loop',
    description: 'the spec',
    status: 'review',
    priority: 'P1',
    workflowId,
    position: 1000,
    createdBy: ownerId,
  });
  insert('task_repos', { task_id: taskId, repo_id: repoId });
  return taskId;
}

test('a project exports its shape and memory, and repos as references only', () => {
  seedTask();

  const payload: any = portability.exportProject(projectId).payload;
  assert.equal(payload.format, 'friday.project/1.1');
  assert.equal(payload.repos.length, 1);
  assert.equal(payload.repos[0].name, 'web');
  // Machine-specific facts must not travel: they would point a fresh import at a
  // folder and an account that do not exist there.
  assert.equal(payload.project.root_path, undefined);
  assert.equal(payload.project.github_account, undefined);
  assert.equal(payload.workflows[0].name, 'Feature');
  assert.ok(payload.workflows[0].yaml.includes('Feature'), 'workflows travel as YAML, not as ids');
  assert.equal(payload.tasks.length, 1);
});

test('importing a project refuses a name already in use rather than merging into it', () => {
  const payload = portability.exportProject(projectId).payload;
  const before = many('SELECT id FROM projects').length;
  assert.throws(() => portability.importProject(payload, ownerId, {}), /already exists/);
  assert.equal(many('SELECT id FROM projects').length, before, 'a rejected import must leave no project row behind');
});

test('an imported project rebuilds its repos, workflows and tasks under a new name', () => {
  seedTask();
  const payload = portability.exportProject(projectId).payload;
  const name = `Imported ${crypto.randomUUID().slice(0, 8)}`;
  const res = portability.importProject(payload, ownerId, { name });
  cleanup.push(res.project_id);

  assert.equal(one<any>('SELECT name FROM projects WHERE id = ?', res.project_id)!.name, name);
  assert.equal(many('SELECT id FROM repos WHERE project_id = ?', res.project_id).length, 1);
  assert.equal(many('SELECT id FROM workflows WHERE project_id = ?', res.project_id).length, 1);
  assert.equal(many('SELECT id FROM tasks WHERE project_id = ?', res.project_id).length, 1);
  assert.ok(
    res.notes.some(n => /needs its checkout/.test(n)),
    'a repo without a checkout should be called out',
  );
});

test("a repo's role, role_source and consumes edges export by name and reimport resolved to ids", () => {
  const backendId = makeRepo(projectId, { name: 'backend', role: 'backend', roleSource: 'set' }).id;
  update('repos', repoId, { role: 'web', consumes: JSON.stringify([backendId]), role_source: 'proposed' });

  const payload: any = portability.exportProject(projectId).payload;
  const webExport = payload.repos.find((r: any) => r.name === 'web');
  const backendExport = payload.repos.find((r: any) => r.name === 'backend');
  assert.equal(webExport.role, 'web');
  assert.equal(webExport.role_source, 'proposed');
  assert.deepEqual(webExport.consumes, ['backend'], 'consumes travels as the sibling repo name, not its id');
  assert.equal(backendExport.role, 'backend');
  assert.equal(backendExport.role_source, 'set');
  assert.deepEqual(backendExport.consumes, []);

  const name = `Imported ${crypto.randomUUID().slice(0, 8)}`;
  const res = portability.importProject(payload, ownerId, { name });
  cleanup.push(res.project_id);

  const importedWeb = one<any>('SELECT * FROM repos WHERE project_id = ? AND name = ?', res.project_id, 'web')!;
  const importedBackend = one<any>('SELECT * FROM repos WHERE project_id = ? AND name = ?', res.project_id, 'backend')!;
  assert.equal(importedWeb.role, 'web');
  assert.equal(importedWeb.role_source, 'proposed');
  assert.deepEqual(
    JSON.parse(importedWeb.consumes),
    [importedBackend.id],
    'the consumed repo name should resolve to its id on this instance',
  );
  assert.equal(importedBackend.role, 'backend');
  assert.equal(importedBackend.role_source, 'set');
});

test('a consumes edge naming a repo that did not import is dropped rather than failing the import', () => {
  const payload: any = portability.exportProject(projectId).payload;
  const webExport = payload.repos.find((r: any) => r.name === 'web');
  webExport.consumes = ['not-a-real-repo'];

  const name = `Imported ${crypto.randomUUID().slice(0, 8)}`;
  const res = portability.importProject(payload, ownerId, { name });
  cleanup.push(res.project_id);

  const importedWeb = one<any>('SELECT * FROM repos WHERE project_id = ? AND name = ?', res.project_id, 'web')!;
  assert.deepEqual(JSON.parse(importedWeb.consumes), []);
});

test("a project's documents travel with it and come back under the same slugs", () => {
  const note = docs.createNote(projectId, {
    title: 'Coding standards',
    description: 'House style',
    content: '# Standards\n- tests first',
    userId: ownerId,
  });
  const png = docs.create(projectId, {
    title: 'Brand kit',
    data: Buffer.from('fake-png'),
    filename: 'kit.png',
    mediaType: 'image/png',
    userId: ownerId,
  });

  const payload: any = portability.exportProject(projectId).payload;
  assert.deepEqual(payload.docs.map((d: any) => d.slug).sort(), ['brand-kit', 'coding-standards']);
  assert.equal(portability.describeProjectImport(payload).docs, 2);

  const name = `Imported ${crypto.randomUUID().slice(0, 8)}`;
  const res = portability.importProject(payload, ownerId, { name });
  cleanup.push(res.project_id);

  const importedNote = docs.bySlug(res.project_id, 'coding-standards')!;
  assert.equal(importedNote.title, 'Coding standards');
  assert.equal(importedNote.description, 'House style');
  assert.equal(docs.readText(importedNote), '# Standards\n- tests first');
  assert.notEqual(importedNote.id, note.id, 'a new row on this side');

  const importedPng = docs.bySlug(res.project_id, 'brand-kit')!;
  assert.equal(importedPng.media_type, 'image/png');
  assert.equal(docs.readBytes(importedPng).toString(), 'fake-png');
  assert.notEqual(importedPng.id, png.id);

  // An export from before documents existed still imports.
  delete payload.docs;
  const older = portability.importProject(payload, ownerId, { name: `${name} old` });
  cleanup.push(older.project_id);
  assert.equal(docs.list(older.project_id).length, 0);
});

test("a project import does not report its tasks' own bundled docs as already existing, once per task", () => {
  // A task export always bundles the documents it refers to, so a single-task
  // import still stands on its own - but a project import writes the whole
  // project's docs first, so every task bundle re-carries a doc the project
  // already wrote. Without import_docs: false, each task's own doc loop would
  // find the slug already there and note it, once per referencing task.
  const doc = docs.create(projectId, {
    title: 'Design spec',
    description: 'the shape of the fix',
    data: Buffer.from('# Spec'),
    filename: 'spec.md',
    mediaType: 'text/markdown',
    userId: ownerId,
  });
  makeTask(projectId, {
    title: 'Task A',
    description: `See @doc:${doc.slug}.`,
    status: 'ready',
    priority: 'P2',
    position: 1000,
    createdBy: ownerId,
  });
  makeTask(projectId, {
    title: 'Task B',
    description: `Also see @doc:${doc.slug}.`,
    status: 'ready',
    priority: 'P2',
    position: 2000,
    createdBy: ownerId,
  });

  const payload: any = portability.exportProject(projectId).payload;
  assert.equal(payload.tasks.length, 2);

  const name = `Imported ${crypto.randomUUID().slice(0, 8)}`;
  const res = portability.importProject(payload, ownerId, { name });
  cleanup.push(res.project_id);

  assert.ok(
    !res.notes.some(n => /already exists/.test(n)),
    'the project bundle already carried the doc once; no task should re-report it',
  );
  assert.equal(
    docs.list(res.project_id).filter(d => d.slug === doc.slug).length,
    1,
    'exactly one copy of the doc landed, not one per referencing task',
  );
});

test('describeProjectImport flags a name already taken on this instance', () => {
  const payload: any = portability.exportProject(projectId).payload;
  // The bundle's own project is still on this instance under that same name.
  assert.equal(portability.describeProjectImport(payload).name_taken, true);

  payload.project.name = `Free ${crypto.randomUUID().slice(0, 8)}`;
  assert.equal(portability.describeProjectImport(payload).name_taken, false);
});

test("a project exports only its own memory tier, and import ignores an older bundle's machine tiers", () => {
  const project = one<any>('SELECT * FROM projects WHERE id = ?', projectId)!;
  memory.writeFile('project', project, 'notes', '# notes\n- keep this one');

  const payload: any = portability.exportProject(projectId).payload;
  assert.deepEqual(Object.keys(payload.memory), ['project'], 'only the project tier travels');
  assert.ok(payload.memory.project.some((f: any) => f.name === 'notes.md'));

  // An older bundle may still carry the two machine-wide tiers; a project
  // import must ignore them rather than overwrite this machine's own memory.
  const marker = `stowaway-${crypto.randomUUID().slice(0, 8)}`;
  payload.memory.global = [{ name: marker, content: `# ${marker}`, updated_at: null }];
  payload.memory.system = [{ name: marker, content: `# ${marker}`, updated_at: null }];

  const name = `Imported ${crypto.randomUUID().slice(0, 8)}`;
  const res = portability.importProject(payload, ownerId, { name });
  cleanup.push(res.project_id);

  const importedProject = one<any>('SELECT * FROM projects WHERE id = ?', res.project_id)!;
  assert.ok(memory.listFiles('project', importedProject).some(f => f.name === 'notes.md'));
  assert.ok(
    !memory.listFiles('global').some(f => f.name === `${marker}.md`),
    'a project import must never write to the global tier',
  );
  assert.ok(
    !memory.listFiles('system').some(f => f.name === `${marker}.md`),
    'a project import must never write to the system tier',
  );
});

test('a project keeps its automation and verification settings, and its default repo by name', () => {
  update('projects', projectId, {
    auto_approve_plans: 1,
    verification: JSON.stringify({
      kind: 'web',
      start: 'npm start',
      build: null,
      ready: '/api/health',
      env: {},
      login: null,
      timeoutSec: 120,
    }),
    mcp: JSON.stringify({ enabled: ['linear'], write: [] }),
    default_repo_id: repoId,
  });

  const payload: any = portability.exportProject(projectId).payload;
  assert.equal(payload.project.auto_approve_plans, true);
  assert.equal(payload.project.verification.kind, 'web');
  assert.equal(payload.project.verification.start, 'npm start');
  assert.deepEqual(payload.project.mcp.enabled, ['linear']);
  assert.equal(payload.project.default_repo, 'web');

  const name = `Imported ${crypto.randomUUID().slice(0, 8)}`;
  const res = portability.importProject(payload, ownerId, { name });
  cleanup.push(res.project_id);

  const row = one<any>('SELECT * FROM projects WHERE id = ?', res.project_id)!;
  assert.equal(row.auto_approve_plans, 1);
  assert.equal(JSON.parse(row.verification).kind, 'web');
  assert.deepEqual(JSON.parse(row.mcp).enabled, ['linear']);
  assert.ok(row.default_repo_id, 'the default repo should have resolved by name');
  const importedRepo = one<any>('SELECT name FROM repos WHERE id = ?', row.default_repo_id)!;
  assert.equal(importedRepo.name, 'web');
});

test('a project with no verification or mcp settings imports with both null', () => {
  const payload: any = portability.exportProject(projectId).payload;
  assert.equal(payload.project.verification, null);
  assert.equal(payload.project.mcp, null);

  const name = `Imported ${crypto.randomUUID().slice(0, 8)}`;
  const res = portability.importProject(payload, ownerId, { name });
  cleanup.push(res.project_id);

  const row = one<any>('SELECT verification, mcp FROM projects WHERE id = ?', res.project_id)!;
  assert.equal(row.verification, null);
  assert.equal(row.mcp, null);
});

test('a project restores dependency edges between its own tasks, and notes ones that do not resolve', () => {
  const idA = seedTask();
  const { id: idB } = makeTask(projectId, {
    title: 'Second ticket',
    status: 'ready',
    priority: 'P2',
    position: 2000,
    createdBy: ownerId,
  });
  insert('task_deps', { task_id: idB, depends_on_id: idA, reason: 'blocks' });

  const payload: any = portability.exportProject(projectId).payload;
  // Tamper with the bundle to add an edge whose target key will not resolve -
  // as if a sibling task had failed to import, or had never been in the file.
  const taskB = payload.tasks.find((t: any) => t.task.title === 'Second ticket');
  taskB.depends_on.push({ key: 'not-a-real-key', reason: 'ghost' });

  const name = `Imported ${crypto.randomUUID().slice(0, 8)}`;
  const res = portability.importProject(payload, ownerId, { name });
  cleanup.push(res.project_id);

  const importedA = one<any>(
    'SELECT id FROM tasks WHERE project_id = ? AND title = ?',
    res.project_id,
    'Fix the login loop',
  )!;
  const importedB = one<any>(
    'SELECT id FROM tasks WHERE project_id = ? AND title = ?',
    res.project_id,
    'Second ticket',
  )!;
  const edges = many<any>('SELECT * FROM task_deps WHERE task_id = ?', importedB.id);
  assert.equal(edges.length, 1);
  assert.equal(edges[0].depends_on_id, importedA.id);
  assert.equal(edges[0].reason, 'blocks');

  // The restored-edge count lives on the result's `created.edges`, not as a
  // note - the summary line renders it, so there is nothing left to duplicate.
  assert.equal(res.created.edges, 1);
  assert.ok(res.notes.some(n => /"Second ticket".*did not import/.test(n)));
  // The per-task "not in this file" note importTask writes for a single-task
  // import is redundant once a project import has resolved what it can.
  assert.ok(!res.notes.some(n => /not in this file/.test(n)));
});

test("a project keeps a lesson's original timestamps on import", () => {
  const createdAt = '2020-01-02T03:04:05.000Z';
  const updatedAt = '2020-06-07T08:09:10.000Z';
  insert('lessons', {
    project_id: projectId,
    tier: 'project',
    situation: 'deploy',
    symptom: 'flaky',
    rule: 'retry with backoff',
    scope: '{}',
    provenance: 'manual',
    confidence: 0.8,
    status: 'active',
    created_at: createdAt,
    updated_at: updatedAt,
  });

  const payload: any = portability.exportProject(projectId).payload;
  assert.equal(payload.lessons[0].created_at, createdAt);
  assert.equal(payload.lessons[0].updated_at, updatedAt);

  const name = `Imported ${crypto.randomUUID().slice(0, 8)}`;
  const res = portability.importProject(payload, ownerId, { name });
  cleanup.push(res.project_id);

  const row = one<any>('SELECT created_at, updated_at FROM lessons WHERE project_id = ?', res.project_id)!;
  assert.equal(row.created_at, createdAt);
  assert.equal(row.updated_at, updatedAt);
});

test('a project export carries its own origin, and a project import threads skip_if_imported through with nothing to skip', () => {
  seedTask();
  const payload: any = portability.exportProject(projectId).payload;
  assert.equal(payload.origin.id, projectId);
  assert.ok(payload.origin.instance);

  // A project import always creates a brand-new project, so none of its tasks
  // can ever already be there - skip_if_imported has nothing to match against
  // today, but it must still be accepted and change nothing.
  const name = `Imported ${crypto.randomUUID().slice(0, 8)}`;
  const res = portability.importProject(payload, ownerId, { name, skip_if_imported: true });
  cleanup.push(res.project_id);

  assert.equal(many('SELECT id FROM tasks WHERE project_id = ?', res.project_id).length, 1);
  assert.ok(!res.notes.some(n => /skipped/.test(n)));
});

test('a brand document keeps its part through export and import, and a stray part is coerced', () => {
  const logo = docs.create(projectId, {
    title: 'Logo',
    data: Buffer.from('svg'),
    filename: 'logo.png',
    mediaType: 'image/png',
    userId: ownerId,
    kind: 'brand',
    part: 'logo',
  });
  const payload: any = portability.exportProject(projectId).payload;
  const exported = payload.docs.find((d: any) => d.slug === logo.slug);
  assert.equal(exported.part, 'logo');
  exported.part = 'nonsense';
  const plain = payload.docs.find((d: any) => d.slug !== logo.slug);
  if (plain) plain.part = 'logo';

  const res = portability.importProject(payload, ownerId, { name: `Imported ${crypto.randomUUID().slice(0, 8)}` });
  cleanup.push(res.project_id);
  assert.equal(docs.bySlug(res.project_id, logo.slug)!.part, 'other');
  if (plain) assert.equal(docs.bySlug(res.project_id, plain.slug)!.part, null);

  exported.part = 'logo';
  const res2 = portability.importProject(payload, ownerId, { name: `Imported ${crypto.randomUUID().slice(0, 8)}` });
  cleanup.push(res2.project_id);
  assert.equal(docs.bySlug(res2.project_id, logo.slug)!.part, 'logo');
});
