import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { one, insert } from '../db.js';
import * as gitops from '../services/gitops.js';
import { projectsRouter } from './projects.js';
import {
  makeOwner,
  makeUser,
  makeProject,
  makeRepo,
  makeWorkflow,
  joinProject,
  cleanupProject,
  withApp,
} from '../test/fixtures.js';

// A couple of tests below register real repos at project-creation time
// (POST /projects goes through gitops.isGitRepo, which shells out to real
// git), the same reason services/runner/workspace.test.ts and
// services/gitops.test.ts spawn real throwaway repositories instead of
// mocking git.
vi.setConfig({ testTimeout: 30_000 });

async function initRepo(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'projects-test-'));
  await gitops.git(['init', '-q', '-b', 'main'], dir);
  await gitops.git(['config', 'user.email', 'test@example.com'], dir);
  await gitops.git(['config', 'user.name', 'Test'], dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'base\n');
  await gitops.git(['add', '-A'], dir);
  await gitops.git(['commit', '-q', '-m', 'initial'], dir);
  return dir;
}

// A task_drafts row with the columns startDraft itself writes; tests only override
// what they are asserting on.
function makeDraft(
  projectId: number,
  opts: {
    status?: string;
    input?: Record<string, unknown>;
    draft?: Record<string, unknown> | null;
    error?: string | null;
    updatedAt?: string;
  } = {},
): number {
  const input = { title: '', description: '', priority: 'P2', workflow_id: null, repo_ids: [], label_ids: [] };
  return insert('task_drafts', {
    project_id: projectId,
    status: opts.status ?? 'ready',
    from_scratch: 0,
    input: JSON.stringify({ ...input, ...opts.input }),
    draft: opts.draft === undefined ? null : opts.draft === null ? null : JSON.stringify({ ...input, ...opts.draft }),
    error: opts.error ?? null,
    cost_usd: 0,
    created_by: null,
    attachment_bucket: null,
    created_at: opts.updatedAt ?? '2026-01-01T00:00:00.000Z',
    updated_at: opts.updatedAt ?? '2026-01-01T00:00:00.000Z',
  });
}

// ---------- PATCH /projects/:id (task #31: configurable project prefix) ----------

test('setting a project prefix persists it and it is returned by GET /projects/:id', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const patchRes = await fetch(`${base}/api/projects/${project.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefix: 'FRI' }),
      });
      assert.equal(patchRes.status, 200);

      const getRes = await fetch(`${base}/api/projects/${project.id}`);
      const body: any = await getRes.json();
      assert.equal(body.project.prefix, 'FRI', 'project settings should persist and return the configured prefix');
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- the repo new tasks start on ----------

test('the default repo round-trips through PATCH and GET, and clears on empty', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repoId = makeRepo(project.id, { name: 'web', path: '/tmp/x/web' }).id;
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const patch = (body: unknown) =>
        fetch(`${base}/api/projects/${project.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const read = async () =>
        (await (await fetch(`${base}/api/projects/${project.id}`)).json()).project.default_repo_id;

      assert.equal((await patch({ default_repo_id: repoId })).status, 200);
      assert.equal(await read(), repoId, 'the chosen repo should be the project default');

      assert.equal((await patch({ default_repo_id: null })).status, 200);
      assert.equal(await read(), null, 'clearing it should put the repo field back to "choose every time"');

      // A repo from another project must never become this one's default.
      const other = makeProject({ owner: owner.id });
      const strayId = makeRepo(other.id, { name: 'stray', path: '/tmp/y/stray' }).id;
      assert.equal((await patch({ default_repo_id: strayId })).status, 400);
      cleanupProject(other.id);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// Found by the product-tasks end-to-end pass: optionalId carries .default(null),
// so wrapping it in .optional() made an absent key parse as null under zod 4,
// and a PATCH that only named one default silently cleared the other.
test('patching one project default leaves the other exactly as it was', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repoId = makeRepo(project.id, { name: 'web', path: '/tmp/x/web' }).id;
  const wf = makeWorkflow(project.id, { name: 'Feature' });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const patch = (body: unknown) =>
        fetch(`${base}/api/projects/${project.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const read = async () => (await (await fetch(`${base}/api/projects/${project.id}`)).json()).project;

      assert.equal((await patch({ default_workflow_id: wf.id })).status, 200);
      assert.equal((await patch({ default_repo_id: repoId })).status, 200);
      const after = await read();
      assert.equal(after.default_repo_id, repoId);
      assert.equal(after.default_workflow_id, wf.id, 'setting the default repo must not clear the default workflow');

      assert.equal((await patch({ prefix: 'FRI' })).status, 200);
      const later = await read();
      assert.equal(later.default_repo_id, repoId, 'an unrelated patch must not clear the default repo');
      assert.equal(later.default_workflow_id, wf.id, 'an unrelated patch must not clear the default workflow');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('deleting the default repo leaves the project without one rather than dangling', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repoId = makeRepo(project.id, { name: 'web', path: '/tmp/x/web' }).id;
  try {
    await withApp(owner.id, projectsRouter, async base => {
      await fetch(`${base}/api/projects/${project.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ default_repo_id: repoId }),
      });
      const del = await fetch(`${base}/api/projects/${project.id}/repos/${repoId}`, { method: 'DELETE' });
      assert.equal(del.status, 200);

      const body: any = await (await fetch(`${base}/api/projects/${project.id}`)).json();
      assert.equal(body.project.default_repo_id, null, 'the default should be cleared with the repo it pointed at');
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- what part of the product a repo is (role and consumes edges) ----------

test('a role and consumes edges round-trip through PATCH, mark role_source "set", and come back narrowed on GET', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const backend = makeRepo(project.id, { name: 'backend', path: '/tmp/x/backend' });
  const web = makeRepo(project.id, { name: 'web', path: '/tmp/x/web' });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const patch = await fetch(`${base}/api/projects/${project.id}/repos/${web.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'web', consumes: [backend.id] }),
      });
      assert.equal(patch.status, 200);

      const body: any = await (await fetch(`${base}/api/projects/${project.id}`)).json();
      const webRepo = body.repos.find((r: any) => r.id === web.id);
      assert.equal(webRepo.role, 'web', 'the saved role should be returned narrowed to a RepoRole');
      assert.equal(webRepo.role_source, 'set', 'a person setting the role marks it set, not proposed');
      assert.deepEqual(webRepo.consumes, [backend.id], 'consumes should be a plain number array, not a JSON string');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a role outside REPO_ROLES is refused', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id, { name: 'web', path: '/tmp/x/web' });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/repos/${repo.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'database' }),
      });
      assert.equal(res.status, 400);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a consumes id outside the project is refused', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id, { name: 'web', path: '/tmp/x/web' });
  const other = makeProject({ owner: owner.id });
  const stray = makeRepo(other.id, { name: 'stray', path: '/tmp/y/stray' });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/repos/${repo.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consumes: [stray.id] }),
      });
      assert.equal(res.status, 400);
    });
  } finally {
    cleanupProject(project.id);
    cleanupProject(other.id);
  }
});

test('a repo cannot consume itself', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id, { name: 'web', path: '/tmp/x/web' });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/repos/${repo.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consumes: [repo.id] }),
      });
      assert.equal(res.status, 400);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- the workflow a new task starts on when nobody picks one ----------

test('the default workflow round-trips through PATCH and GET, clears on null, and rejects a workflow from another project', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id, { name: 'Feature' });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const patch = (body: unknown) =>
        fetch(`${base}/api/projects/${project.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const read = async () =>
        (await (await fetch(`${base}/api/projects/${project.id}`)).json()).project.default_workflow_id;

      assert.equal(await read(), null, 'a project starts with no default workflow set');

      assert.equal((await patch({ default_workflow_id: wf.id })).status, 200);
      assert.equal(await read(), wf.id, 'the chosen workflow should be the project default');

      assert.equal((await patch({ default_workflow_id: null })).status, 200);
      assert.equal(await read(), null, 'clearing it should put the project back to guessing');

      // A workflow from another project must never become this one's default.
      const other = makeProject({ owner: owner.id });
      const foreignWf = makeWorkflow(other.id, { name: 'Feature' });
      const bad = await patch({ default_workflow_id: foreignWf.id });
      assert.equal(bad.status, 400);
      assert.match((await bad.json()).error, /workflow not found/);
      cleanupProject(other.id);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- POST /projects ----------

test('a new project defaults to the Feature workflow the builtin seed just created', async () => {
  const owner = makeOwner();
  let projectId: number | null = null;
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const res = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `Fresh ${Date.now()}` }),
      });
      assert.equal(res.status, 200);
      const body: any = await res.json();
      projectId = body.id;

      const feature = one<{ id: number }>(
        `SELECT id FROM workflows WHERE project_id = ? AND name = 'Feature'`,
        body.id,
      );
      assert.ok(feature, 'the builtin seed should have created a Feature workflow');
      assert.equal(body.default_workflow_id, feature.id);
    });
  } finally {
    if (projectId) cleanupProject(projectId);
  }
});

// "Cross-repo change" folded into Feature, whose plan stage names the
// repositories a change touches, so the repository count no longer picks a
// different default (docs/workflow-simplification-plan.md, Phase 2).
test('a new project with more than one repo registered at creation still defaults to Feature', async () => {
  const owner = makeOwner();
  const repoA = await initRepo();
  const repoB = await initRepo();
  let projectId: number | null = null;
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const res = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Cross repo ${Date.now()}`,
          repos: [
            { path: repoA, is_default: true },
            { path: repoB, is_default: false },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body: any = await res.json();
      projectId = body.id;

      const feature = one<{ id: number }>(
        `SELECT id FROM workflows WHERE project_id = ? AND name = 'Feature'`,
        body.id,
      );
      assert.ok(feature, 'the builtin seed should have created a Feature workflow');
      assert.equal(
        body.default_workflow_id,
        feature.id,
        'the repository count no longer picks a different default workflow',
      );
    });
  } finally {
    if (projectId) cleanupProject(projectId);
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
  }
});

// ---------- verification is discovered, not configured ----------

// The patch schema is not strict, so a body that still carries `verification`
// is not rejected: the key is dropped and everything else in it applies. What
// matters is that the column is never written from a request and never read back.
test('PATCH ignores a verification key and GET no longer returns one', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id, verification: { kind: 'other' } });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed', verification: { kind: 'web', start: 'npm start', ready: '/' } }),
      });
      assert.equal(res.status, 200);
      const body = (await (await fetch(`${base}/api/projects/${project.id}`)).json()) as {
        project: Record<string, unknown>;
      };
      assert.equal(body.project.name, 'Renamed');
      assert.equal('verification' in body.project, false);
      assert.equal(
        one<{ verification: string | null }>('SELECT verification FROM projects WHERE id = ?', project.id)!
          .verification,
        JSON.stringify({ kind: 'other' }),
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- task #71: Auto Approve Plans ----------

test('Auto Approve Plans defaults to off and round-trips through PATCH and GET', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const read = async () =>
        (await (await fetch(`${base}/api/projects/${project.id}`)).json()).project.auto_approve_plans;

      assert.equal(await read(), false, 'a new project should not auto-approve plans');

      const patch = (body: unknown) =>
        fetch(`${base}/api/projects/${project.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });

      assert.equal((await patch({ auto_approve_plans: true })).status, 200);
      assert.equal(await read(), true, 'enabling it should persist and be reflected on GET');

      assert.equal((await patch({ auto_approve_plans: false })).status, 200);
      assert.equal(await read(), false, 'disabling it should also persist');
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- task creation plan step 4: drafts waiting on a person ----------

test('the dashboard lists ready and failed drafts with their heading, newest first, and skips running ones', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id, prefix: 'FRI' });
  try {
    const olderId = makeDraft(project.id, {
      status: 'ready',
      input: { title: 'typed title', description: 'ignored' },
      draft: { title: 'Fix the login redirect loop' },
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const newerId = makeDraft(project.id, {
      status: 'error',
      input: { title: '', description: 'first line of the ask\nmore detail below' },
      draft: null,
      error: 'the editor failed',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
    makeDraft(project.id, { status: 'running' });

    await withApp(owner.id, projectsRouter, async base => {
      const body: any = await (await fetch(`${base}/api/dashboard`)).json();
      assert.equal(body.drafts.length, 2, 'the running draft should not appear');
      assert.deepEqual(
        body.drafts.map((d: any) => d.id),
        [newerId, olderId],
        'newest updated_at should come first',
      );

      const ready = body.drafts.find((d: any) => d.id === olderId);
      assert.equal(ready.status, 'ready');
      assert.equal(ready.title, 'Fix the login redirect loop', 'a ready draft is named from draft.title');
      assert.equal(ready.error, null);
      assert.equal(ready.project_id, project.id);
      assert.equal(ready.project_prefix, 'FRI');

      const failed = body.drafts.find((d: any) => d.id === newerId);
      assert.equal(failed.status, 'error');
      assert.equal(
        failed.title,
        'first line of the ask',
        'a failed draft with no title falls back to the first line of the description',
      );
      assert.equal(failed.error, 'the editor failed');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a draft in a project the person is not a member of does not appear on their dashboard', async () => {
  const member = makeUser({ role: 'member' });
  const own = makeProject({ owner: null });
  const other = makeProject({ owner: null });
  joinProject(own.id, member.id);
  try {
    const ownDraftId = makeDraft(own.id, { draft: { title: 'my project draft' } });
    makeDraft(other.id, { draft: { title: 'someone elses draft' } });

    await withApp(member.id, projectsRouter, async base => {
      const body: any = await (await fetch(`${base}/api/dashboard`)).json();
      assert.deepEqual(
        body.drafts.map((d: any) => d.id),
        [ownDraftId],
        'only drafts from projects the person belongs to should appear',
      );
    });
  } finally {
    cleanupProject(own.id);
    cleanupProject(other.id);
  }
});

// ---------- the model ladder (docs/workflow-simplification-plan.md, Phase 3) ----------

test('the model ladder round-trips through PATCH and GET, merges one rung at a time, and refuses a bad effort', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const read = async () => (await (await fetch(`${base}/api/projects/${project.id}`)).json()).project.model_ladder;
      const patch = (body: unknown) =>
        fetch(`${base}/api/projects/${project.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });

      assert.deepEqual(
        await read(),
        {
          think: { model: 'claude-fable-5-1', effort: 'high' },
          build: { model: 'claude-opus-5', effort: 'high' },
          mechanical: { model: 'sonnet', effort: 'medium' },
        },
        'a project that never chose runs on the defaults',
      );

      assert.equal((await patch({ model_ladder: { build: { model: 'opus', effort: 'xhigh' } } })).status, 200);
      const after = await read();
      assert.deepEqual(after.build, { model: 'opus', effort: 'xhigh' });
      assert.deepEqual(after.think, { model: 'claude-fable-5-1', effort: 'high' }, 'a rung not sent keeps what it had');

      const badEffort = await patch({ model_ladder: { think: { model: 'opus', effort: 'ultra' } } });
      assert.equal(badEffort.status, 400);
      assert.match((await badEffort.json()).error, /effort must be one of/);
      const badRung = await patch({ model_ladder: { turbo: { model: 'opus' } } });
      assert.equal(badRung.status, 400);
      assert.deepEqual((await read()).build, { model: 'opus', effort: 'xhigh' }, 'a refused patch changes nothing');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('the merge method defaults to squash, round-trips through PATCH, and rejects an unknown value', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const patch = (body: unknown) =>
        fetch(`${base}/api/projects/${project.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const read = async () => (await (await fetch(`${base}/api/projects/${project.id}`)).json()).project.merge_method;

      assert.equal(await read(), 'squash', 'a project nobody configured squashes');
      assert.equal((await patch({ merge_method: 'rebase' })).status, 200);
      assert.equal(await read(), 'rebase');
      assert.equal((await patch({ merge_method: 'fast-forward' })).status, 400);
      assert.equal(await read(), 'rebase', 'a refused value changes nothing');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('the project Autopilot switch turns auto-run on, clears a breaker pause, and rejects a junk value', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id, autopilotPausedReason: 'Three tasks in a row parked.' });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const patch = (body: unknown) =>
        fetch(`${base}/api/projects/${project.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const read = async () => {
        const p = (await (await fetch(`${base}/api/projects/${project.id}`)).json()).project;
        return [p.auto_run, p.autopilot, p.autopilot_paused_reason];
      };

      assert.deepEqual(await read(), [false, false, 'Three tasks in a row parked.']);
      assert.equal((await patch({ autopilot: true })).status, 200);
      assert.deepEqual(await read(), [true, true, null], 'on implies auto-run, and a press clears the pause');
      assert.equal((await patch({ autopilot: false, auto_run: true })).status, 200);
      assert.deepEqual(await read(), [true, false, null], 'Auto-run without Autopilot');
      assert.equal((await patch({ autopilot: 'yes' })).status, 400);
      assert.equal((await patch({ autopilot_when_stuck: 'panic' })).status, 400);
      assert.equal((await patch({ autopilot_when_stuck: 'decide' })).status, 200);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('the project auto-merge switch is off by default, saved on its own, and leaves Autopilot and auto-run alone', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const patch = (body: unknown) =>
        fetch(`${base}/api/projects/${project.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const read = async () => {
        const p = (await (await fetch(`${base}/api/projects/${project.id}`)).json()).project;
        return [p.auto_merge, p.autopilot, p.auto_run];
      };

      assert.deepEqual(await read(), [false, false, false]);
      assert.equal((await patch({ auto_merge: true })).status, 200);
      assert.deepEqual(await read(), [true, false, false]);
      assert.equal((await patch({ auto_merge: 'yes' })).status, 400);
      assert.equal((await patch({ auto_merge: false })).status, 200);
      assert.deepEqual(await read(), [false, false, false]);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('the Autopilot feature caps are null by default, saved through PATCH, cleared with null, and reject junk', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const patch = (body: unknown) =>
        fetch(`${base}/api/projects/${project.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const read = async () => {
        const p = (await (await fetch(`${base}/api/projects/${project.id}`)).json()).project;
        return [p.autopilot_max_turns, p.autopilot_max_hours];
      };

      assert.deepEqual(await read(), [null, null]);
      assert.equal((await patch({ autopilot_max_turns: 500, autopilot_max_hours: 8 })).status, 200);
      assert.deepEqual(await read(), [500, 8]);
      assert.equal((await patch({ autopilot_max_turns: null })).status, 200);
      assert.deepEqual(await read(), [null, 8], 'null clears one cap and leaves the other');
      assert.equal((await patch({ autopilot_max_hours: 0 })).status, 400);
      assert.equal((await patch({ autopilot_max_turns: 1.5 })).status, 400);
      assert.equal((await patch({ autopilot_max_hours: 'many' })).status, 400);
      assert.deepEqual(await read(), [null, 8], 'a refused value changes nothing');
    });
  } finally {
    cleanupProject(project.id);
  }
});
