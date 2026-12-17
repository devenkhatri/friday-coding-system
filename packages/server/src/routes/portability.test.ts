import { test } from 'vitest';
import assert from 'node:assert/strict';
import { portabilityRouter } from './portability.js';
import * as portability from '../services/portability.js';
import { insert } from '../db.js';
import {
  makeOwner,
  makeUser,
  makeProject,
  makeRepo,
  makeWorkflow,
  makeTask,
  joinProject,
  cleanupProject,
  withApp,
  startTestApp,
} from '../test/fixtures.js';

// The HTTP layer: a bundle is uploaded once as a raw body and staged under a
// token, and every route after that (preview, confirm) refers to the token
// instead of re-sending or re-parsing the file.

// The upload is not JSON: it deliberately avoids Content-Type application/json
// so it never runs into the app's own small JSON body limit before it reaches
// this route's own raw parser - the same reason attachments.ts uploads never
// set that content type either.
const uploadInit = (raw: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/octet-stream' },
  body: Buffer.from(JSON.stringify(raw)),
});

test('a task bundle is uploaded, previewed against a chosen project, and imported from the same token', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  const repoId = makeRepo(projectId, { name: 'web' }).id;
  makeWorkflow(projectId, { source: 'builtin' });
  const { id: taskId } = makeTask(projectId, { title: 'Fix the login loop', createdBy: owner });
  insert('task_repos', { task_id: taskId, repo_id: repoId });

  try {
    await withApp(owner, [portabilityRouter], async base => {
      const bundle = portability.exportTask(taskId).payload;

      const uploaded = await (await fetch(`${base}/api/imports`, uploadInit(bundle))).json();
      assert.equal(uploaded.kind, 'task');
      assert.ok(uploaded.token);
      assert.equal(uploaded.summary, null, 'a task bundle uploaded with no project_id has no summary yet');

      const previewed = await (
        await fetch(`${base}/api/projects/${projectId}/tasks/import/preview?token=${uploaded.token}`)
      ).json();
      assert.equal(previewed.summary.title, 'Fix the login loop');
      assert.deepEqual(previewed.suggested.repos, [{ name: 'web', repo_id: repoId }]);

      const imported = await (
        await fetch(`${base}/api/projects/${projectId}/tasks/import`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: uploaded.token, repos: previewed.suggested.repos }),
        })
      ).json();
      assert.ok(imported.task_id);

      // The confirm consumed the staged file; the same token cannot be reused.
      const reused = await fetch(`${base}/api/projects/${projectId}/tasks/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: uploaded.token }),
      });
      assert.equal(reused.status, 410);
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('an upload with a project_id already previews inline, and a project bundle always previews inline', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  const { id: taskId } = makeTask(projectId, { title: 'Ship it', createdBy: owner });

  try {
    await withApp(owner, [portabilityRouter], async base => {
      const taskBundle = portability.exportTask(taskId).payload;
      const withProject = await (
        await fetch(`${base}/api/imports?project_id=${projectId}`, uploadInit(taskBundle))
      ).json();
      assert.equal(withProject.summary.title, 'Ship it');

      const projectBundle = portability.exportProject(projectId).payload;
      const projectUpload = await (await fetch(`${base}/api/imports`, uploadInit(projectBundle))).json();
      assert.equal(projectUpload.kind, 'project');
      assert.ok(projectUpload.summary, 'a project bundle previews without needing a project_id');
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('a whole project is uploaded and imported from its own token', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  makeRepo(projectId, { name: 'web' });
  const { id: taskId } = makeTask(projectId, { title: 'Fix the login loop', createdBy: owner });

  try {
    await withApp(owner, [portabilityRouter], async base => {
      const bundle = portability.exportProject(projectId).payload;
      const uploaded = await (await fetch(`${base}/api/imports`, uploadInit(bundle))).json();
      assert.equal(uploaded.kind, 'project');

      const name = `Imported project ${taskId}`;
      const imported = await (
        await fetch(`${base}/api/projects/import`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: uploaded.token, name }),
        })
      ).json();
      assert.ok(imported.project_id);
      cleanupProject(imported.project_id);
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('an expired or unrecognised token is a 410 on every route that reads one', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;

  try {
    await withApp(owner, [portabilityRouter], async base => {
      const bogus = '00000000-0000-0000-0000-000000000000';

      const preview = await fetch(`${base}/api/projects/${projectId}/tasks/import/preview?token=${bogus}`);
      assert.equal(preview.status, 410);
      assert.match((await preview.json()).error, /that upload has expired/);

      const taskImport = await fetch(`${base}/api/projects/${projectId}/tasks/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: bogus }),
      });
      assert.equal(taskImport.status, 410);

      const projectImport = await fetch(`${base}/api/projects/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: bogus }),
      });
      assert.equal(projectImport.status, 410);
    });
  } finally {
    cleanupProject(projectId);
  }
});

test('a non-member cannot preview an import into a project it cannot see', async () => {
  const owner = makeOwner().id;
  const stranger = makeUser().id;
  const projectId = makeProject({ owner }).id;
  const { id: taskId } = makeTask(projectId, { title: 'Private ticket', createdBy: owner });

  try {
    const app = await startTestApp([portabilityRouter]);
    try {
      const bundle = portability.exportTask(taskId).payload;
      const uploaded = await (await app.fetchAs(owner, '/api/imports', uploadInit(bundle))).json();

      const res = await app.fetchAs(
        stranger,
        `/api/projects/${projectId}/tasks/import/preview?token=${uploaded.token}`,
      );
      assert.equal(res.status, 404, 'a project a stranger cannot see reads as not found, not forbidden');
    } finally {
      await app.close();
    }
  } finally {
    cleanupProject(projectId);
  }
});

test('a staged upload cannot be read by anyone but the user who staged it, even a project admin', async () => {
  const owner = makeOwner().id;
  const admin = makeUser().id;
  const projectId = makeProject({ owner }).id;
  joinProject(projectId, admin, 'admin');
  const { id: taskId } = makeTask(projectId, { title: 'Private ticket', createdBy: owner });

  try {
    const app = await startTestApp([portabilityRouter]);
    try {
      const bundle = portability.exportTask(taskId).payload;
      const uploaded = await (await app.fetchAs(owner, '/api/imports', uploadInit(bundle))).json();

      const preview = await app.fetchAs(
        admin,
        `/api/projects/${projectId}/tasks/import/preview?token=${uploaded.token}`,
      );
      assert.equal(preview.status, 410, "another user's token reads as expired, not forbidden");
      assert.match((await preview.json()).error, /that upload has expired/);

      const confirm = await app.fetchAs(admin, `/api/projects/${projectId}/tasks/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: uploaded.token }),
      });
      assert.equal(confirm.status, 410);

      // The uploader can still use their own token.
      const ownPreview = await app.fetchAs(
        owner,
        `/api/projects/${projectId}/tasks/import/preview?token=${uploaded.token}`,
      );
      assert.equal(ownPreview.status, 200);
    } finally {
      await app.close();
    }
  } finally {
    cleanupProject(projectId);
  }
});

test('a member (not admin) can preview but not confirm a task import', async () => {
  const owner = makeOwner().id;
  const member = makeUser().id;
  const projectId = makeProject({ owner }).id;
  joinProject(projectId, member, 'member');
  const { id: taskId } = makeTask(projectId, { title: 'Team ticket', createdBy: owner });

  try {
    const app = await startTestApp([portabilityRouter]);
    try {
      // Uploaded by the member themself: this test is about the project-role
      // check on preview vs confirm, not about who staged the file (see the
      // dedicated staging-ownership test above).
      const bundle = portability.exportTask(taskId).payload;
      const uploaded = await (await app.fetchAs(member, '/api/imports', uploadInit(bundle))).json();

      const preview = await app.fetchAs(
        member,
        `/api/projects/${projectId}/tasks/import/preview?token=${uploaded.token}`,
      );
      assert.equal(preview.status, 200);

      const confirm = await app.fetchAs(member, `/api/projects/${projectId}/tasks/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: uploaded.token }),
      });
      assert.equal(confirm.status, 403, 'importing writes to the board, so it is admin-only');
    } finally {
      await app.close();
    }
  } finally {
    cleanupProject(projectId);
  }
});

test('a project export filters its top-level tasks by status, or carries none at all', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  makeTask(projectId, { title: 'Open one', status: 'ready', createdBy: owner });
  makeTask(projectId, { title: 'Done one', status: 'done', createdBy: owner, position: 2000 });

  try {
    await withApp(owner, [portabilityRouter], async base => {
      const open = await (await fetch(`${base}/api/projects/${projectId}/export?tasks=open`)).json();
      assert.deepEqual(
        open.tasks.map((t: { task: { title: string } }) => t.task.title),
        ['Open one'],
      );

      const done = await (await fetch(`${base}/api/projects/${projectId}/export?tasks=done`)).json();
      assert.deepEqual(
        done.tasks.map((t: { task: { title: string } }) => t.task.title),
        ['Done one'],
      );

      const none = await (await fetch(`${base}/api/projects/${projectId}/export?tasks=none`)).json();
      assert.equal(none.tasks, undefined);

      const all = await (await fetch(`${base}/api/projects/${projectId}/export?tasks=all`)).json();
      assert.equal(all.tasks.length, 2);
    });
  } finally {
    cleanupProject(projectId);
  }
});
