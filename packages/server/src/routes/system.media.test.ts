import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import http from 'node:http';
import { run as dbRun, one, setSetting } from '../db.js';
import type { ProviderId } from '@friday/shared';
import type { MediaDriver } from '../services/media/types.js';
import { systemRouter } from './system.js';
import { elevenLabsDriver } from '../services/media/drivers/elevenlabs.js';
import { googleDriver } from '../services/media/drivers/google.js';
import { klingDriver } from '../services/media/drivers/kling.js';
import { localDriver } from '../services/media/drivers/local.js';
import { openaiDriver } from '../services/media/drivers/openai.js';
import { runwayDriver } from '../services/media/drivers/runway.js';
import { projectsRouter } from './projects.js';
import { tasksRouter } from './tasks.js';
import {
  cleanupProject,
  makeMediaJob,
  makeOwner,
  makeProject,
  makeRepo,
  makeRun,
  makeTask,
  makeUser,
  withApp,
} from '../test/fixtures.js';

// Media providers in Settings and their spend (docs/video-plan.md, Sub-project
// 4, step 15). The driver table is mocked so no test reaches a vendor, and so
// the answer for a provider with no driver does not depend on which drivers the
// build has registered.

const drivers = vi.hoisted(() => ({ table: new Map<string, unknown>() }));
vi.mock('../services/media/drivers/index.js', () => ({
  driverFor: (id: string) => drivers.table.get(id) ?? null,
}));

const stub = (id: ProviderId, test: MediaDriver['test']): MediaDriver => ({
  id,
  capabilities: ['voice'],
  connected: () => true,
  start: () => Promise.reject(new Error('not used')),
  test,
});

const SECRETS: Record<string, string> = {
  gemini_api_key: 'AIzaSy-secret-gemini-1111',
  openai_api_key: 'sk-secret-openai-2222',
  elevenlabs_api_key: 'sk_secret_eleven_3333',
  runway_api_key: 'key_secret_runway_4444',
  kling_access_key: 'secret-kling-access-5555',
  kling_secret_key: 'secret-kling-secret-6666',
};
const ALL_KEYS = [...Object.keys(SECRETS), 'comfyui_url', 'local_speech_url'];

afterEach(() => {
  drivers.table.clear();
  for (const k of ALL_KEYS) dbRun('DELETE FROM settings WHERE key = ?', k);
});

const jsonHeaders = { 'content-type': 'application/json' };

test('every media secret is masked on GET /settings and a masked value never overwrites it', async () => {
  const owner = makeOwner();
  for (const [k, v] of Object.entries(SECRETS)) setSetting(k, v);
  setSetting('comfyui_url', 'http://127.0.0.1:8188');
  await withApp(owner.id, systemRouter, async base => {
    const text = await (await fetch(`${base}/api/settings`)).text();
    for (const v of Object.values(SECRETS)) assert.ok(!text.includes(v), `a key came back in clear: ${v}`);
    const body = JSON.parse(text) as Record<string, string>;
    for (const k of Object.keys(SECRETS)) assert.equal(body[k], '********');
    assert.equal(body.comfyui_url, 'http://127.0.0.1:8188');
    assert.equal(body.local_speech_url, '');

    // Saving the record as the browser holds it leaves the real keys alone.
    const put = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ ...body, local_speech_url: 'http://127.0.0.1:8880' }),
    });
    assert.equal(put.status, 200);
    const stored = (k: string) => one<{ value: string }>('SELECT value FROM settings WHERE key = ?', k)?.value;
    assert.equal(stored('runway_api_key'), SECRETS.runway_api_key);
    assert.equal(stored('local_speech_url'), 'http://127.0.0.1:8880');
  });
});

test('GET /media-providers lists every provider without a key and marks a driverless one unavailable', async () => {
  const owner = makeOwner();
  setSetting('elevenlabs_api_key', SECRETS.elevenlabs_api_key);
  drivers.table.set(
    'elevenlabs',
    stub('elevenlabs', () => Promise.resolve({ ok: true, message: 'fine' })),
  );
  await withApp(owner.id, systemRouter, async base => {
    const text = await (await fetch(`${base}/api/media-providers`)).text();
    assert.ok(!text.includes(SECRETS.elevenlabs_api_key));
    const body = JSON.parse(text) as {
      providers: { id: string; configured: boolean; available: boolean; connected: boolean; fields: string[] }[];
      models: { provider: string }[];
    };
    const eleven = body.providers.find(p => p.id === 'elevenlabs')!;
    assert.deepEqual([eleven.configured, eleven.available, eleven.connected], [true, true, true]);
    const kling = body.providers.find(p => p.id === 'kling')!;
    assert.deepEqual(kling.fields, ['kling_access_key', 'kling_secret_key']);
    assert.deepEqual([kling.configured, kling.available, kling.connected], [false, false, false]);
    assert.ok(body.models.some(m => m.provider === 'google'));
  });
});

test('POST /media-providers/:id/test answers per provider, including not available yet', async () => {
  const owner = makeOwner();
  const member = makeUser();
  setSetting('runway_api_key', SECRETS.runway_api_key);
  drivers.table.set(
    'elevenlabs',
    stub('elevenlabs', () => Promise.resolve({ ok: true, message: 'Key accepted.' })),
  );
  // A vendor that echoes the key in its refusal must not have it reach the browser.
  drivers.table.set(
    'runway',
    stub('runway', () => Promise.reject(new Error(`401 for ${SECRETS.runway_api_key}`))),
  );
  const post = (base: string, id: string) => fetch(`${base}/api/media-providers/${id}/test`, { method: 'POST' });

  await withApp(owner.id, systemRouter, async base => {
    const ok = await (await post(base, 'elevenlabs')).json();
    assert.deepEqual(ok, { ok: true, available: true, message: 'Key accepted.' });

    const bad = await (await post(base, 'runway')).json();
    assert.equal(bad.ok, false);
    assert.equal(bad.available, true);
    assert.ok(!JSON.stringify(bad).includes(SECRETS.runway_api_key));

    const missing = await (await post(base, 'kling')).json();
    assert.equal(missing.ok, false);
    assert.equal(missing.available, false);
    assert.match(missing.message, /not available yet/i);

    assert.equal((await post(base, 'nonesuch')).status, 400);
  });
  await withApp(member.id, systemRouter, async base => {
    assert.equal((await post(base, 'elevenlabs')).status, 403);
  });
});

test('testing Local reports whether each URL answers, with or without a driver', async () => {
  const owner = makeOwner();
  const server = http.createServer((_req, res) => res.end('ok'));
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  setSetting('comfyui_url', `http://127.0.0.1:${port}`);
  setSetting('local_speech_url', 'http://127.0.0.1:1');
  try {
    await withApp(owner.id, systemRouter, async base => {
      const res = await (await fetch(`${base}/api/media-providers/local/test`, { method: 'POST' })).json();
      assert.equal(res.available, false);
      const [comfy, speech] = res.urls as { key: string; ok: boolean }[];
      assert.deepEqual([comfy.key, comfy.ok], ['comfyui_url', true]);
      assert.deepEqual([speech.key, speech.ok], ['local_speech_url', false]);
    });
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('a project saves its video settings, validated against the registry, and reads them back', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, projectsRouter, async base => {
      const patch = (video: unknown) =>
        fetch(`${base}/api/projects/${project.id}`, {
          method: 'PATCH',
          headers: jsonHeaders,
          body: JSON.stringify({ video }),
        });
      const detail = async () => (await (await fetch(`${base}/api/projects/${project.id}`)).json()).project.video;
      assert.equal((await detail()).budget_usd, 10);

      const good = {
        footage: { provider: 'fake', model: 'fake-clip' },
        stills: null,
        voice: { provider: 'elevenlabs', model: 'eleven_v3', voice_id: 'rachel' },
        music: null,
        budget_usd: 4.5,
      };
      assert.equal((await patch(good)).status, 200);
      assert.deepEqual(await detail(), good);

      assert.equal((await patch({ ...good, footage: { provider: 'google', model: 'no-such-model' } })).status, 400);
      assert.equal((await patch({ ...good, budget_usd: -1 })).status, 400);
      assert.equal((await patch({ ...good, music: { provider: 'nope', model: 'x' } })).status, 400);
      assert.deepEqual(await detail(), good);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('media spend is per run on the task and per provider, project and day in usage', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const task = makeTask(project.id, { title: 'Video', status: 'ready', position: 0 });
  const repo = makeRepo(project.id);
  try {
    const first = makeRun(task.id, project.id, repo.id);
    const second = makeRun(task.id, project.id, repo.id);
    const free = makeRun(task.id, project.id, repo.id);
    makeMediaJob(project.id, task.id, { runId: first.id, provider: 'google', cost: 1.2 });
    // A finished free job (a dry run) is a run that made media at no cost: 0, not null.
    makeMediaJob(project.id, task.id, { runId: free.id, provider: 'fake', cost: 0 });
    makeMediaJob(project.id, task.id, { runId: first.id, provider: 'elevenlabs', cost: 0.3 });
    // A failed job is stored at zero; a job still with a vendor is not spend yet.
    makeMediaJob(project.id, task.id, { runId: first.id, provider: 'google', status: 'failed', cost: 0 });
    makeMediaJob(project.id, task.id, { runId: second.id, provider: 'google', status: 'running', estimate: 9 });

    await withApp(owner.id, [tasksRouter, systemRouter], async base => {
      const detail = await (await fetch(`${base}/api/tasks/${task.id}`)).json();
      const costs = detail.runs.map((r: { id: number; media_cost_usd: number | null }) => [r.id, r.media_cost_usd]);
      assert.deepEqual(costs, [
        [first.id, 1.5],
        [second.id, null],
        [free.id, 0],
      ]);

      const usage = await (await fetch(`${base}/api/usage/media`)).json();
      const mine = usage.by_project.find((p: { project_id: number }) => p.project_id === project.id);
      assert.equal(mine.total_usd, 1.5);
      assert.equal(mine.today_usd, 1.5);
      assert.equal(mine.jobs, 3);
      const google = usage.by_provider.find((p: { provider: string }) => p.provider === 'google');
      assert.ok(google.total_usd >= 1.2);
      assert.ok(usage.totals.total_usd >= 1.5);
      assert.ok(usage.by_day.some((d: { cost_usd: number }) => d.cost_usd >= 1.5));
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a key saved through PUT /settings is the one each real driver reads', async () => {
  const owner = makeOwner();
  const drivers = [googleDriver, openaiDriver, elevenLabsDriver, runwayDriver, klingDriver, localDriver];
  assert.deepEqual(
    drivers.map(d => d.connected()),
    [false, false, false, false, false, false],
  );
  await withApp(owner.id, systemRouter, async base => {
    const put = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({
        ...SECRETS,
        comfyui_url: 'http://127.0.0.1:8188',
        local_speech_url: 'http://127.0.0.1:8880',
      }),
    });
    assert.equal(put.status, 200);
  });
  assert.deepEqual(
    drivers.map(d => [d.id, d.connected()]),
    [
      ['google', true],
      ['openai', true],
      ['elevenlabs', true],
      ['runway', true],
      ['kling', true],
      ['local', true],
    ],
  );
});
