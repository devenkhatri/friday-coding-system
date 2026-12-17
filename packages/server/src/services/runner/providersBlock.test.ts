import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Capability, ProviderId } from '@friday/shared';
import { one } from '../../db.js';
import type { MediaDriver } from '../media/types.js';
import { REGISTRY } from '../media/registry.js';
import { cleanupProject, makeMediaJob, makeOwner, makeProject, makeRun, makeTask } from '../../test/fixtures.js';
import type { RunRow } from './state.js';
import type { WorkflowDef } from '../../workflow-schema.js';

// The Providers section (docs/video-plan.md, Sub-project 4, "The prompt block"):
// what is connected, at what price, the budget, the shim and the error rules.

const drivers = vi.hoisted(() => new Map<string, MediaDriver>());
vi.mock('../media/drivers/index.js', () => ({ driverFor: (id: string) => drivers.get(id) ?? null }));

const { providersBlock, exampleCost } = await import('./providersBlock.js');
const { videoBlock } = await import('./videoBlock.js');

function connect(id: ProviderId, capabilities: Capability[]): void {
  drivers.set(id, {
    id,
    capabilities,
    connected: () => true,
    start: async () => ({ status: 'running', vendorJobId: 'x' }),
    test: async () => ({ ok: true, message: 'ok' }),
  });
}

let projectId = 0;
let runId = 0;
beforeEach(() => {
  drivers.clear();
});
afterEach(() => {
  if (projectId) cleanupProject(projectId);
  projectId = 0;
});

function setup(video?: unknown): number {
  projectId = makeProject({ owner: makeOwner().id, video }).id;
  runId = makeRun(makeTask(projectId).id, projectId, null, { status: 'running' }).id;
  return runId;
}

test('no provider connected says so plainly and sends every scene to the kit', () => {
  setup();
  const block = providersBlock({ id: runId, project_id: projectId });
  assert.match(block, /No media provider is connected/);
  assert.match(block, /Generated: none/);
  assert.doesNotMatch(block, /friday-media clip/);
});

test('the Fake provider is not offered unless the project chose the dry run', () => {
  connect('fake', ['clip', 'still', 'voice', 'music']);
  setup();
  assert.match(providersBlock({ id: runId, project_id: projectId }), /No media provider is connected/);
  cleanupProject(projectId);
  setup({ footage: { provider: 'fake', model: 'fake-clip' } });
  const block = providersBlock({ id: runId, project_id: projectId });
  assert.match(block, /fake fake-clip/);
  assert.match(block, /Dry run is selected/);
  assert.match(block, /Not available: stills, voice, music/);
});

test('connected providers list capabilities, models, prices and the shim contract', () => {
  connect('google', ['clip', 'music']);
  connect('elevenlabs', ['voice', 'music']);
  setup({ footage: { provider: 'google', model: 'veo-3.1-fast-generate-preview' }, budget_usd: 5 });
  const block = providersBlock({ id: runId, project_id: projectId });
  assert.match(block, /Clips:/);
  assert.match(block, /google veo-3\.1-fast-generate-preview .*1080p \$0\.12.* per second \[project default\]/);
  assert.match(block, /Voice:\n {2}- elevenlabs eleven_v4 .*\$0\.08 per 1,000 characters/);
  assert.match(block, /Not available: stills/);
  assert.doesNotMatch(block, /runway|kling/);
  for (const kind of ['clip', 'still', 'voice', 'music']) assert.match(block, new RegExp(`friday-media ${kind} `));
  for (const flag of ['--out', '--scene', '--provider', '--model', '--sfx', '--text-file', '--image', '--resolution']) {
    assert.ok(block.includes(flag), flag);
  }
  assert.match(block, /over_budget: .*FRIDAY_QUESTION naming the scene and what it would cost/);
  assert.match(block, /vendor_refused .*rephrase the prompt once/);
  assert.match(block, /no_provider: .*use the kit/);
});

test('the budget line shows the budget, what the run spent and what is left', () => {
  connect('google', ['clip']);
  setup({ footage: { provider: 'google', model: 'veo-3.1-fast-generate-preview' }, budget_usd: 5 });
  makeMediaJob(projectId, one<{ task_id: number }>('SELECT task_id FROM runs WHERE id = ?', runId)!.task_id, {
    runId,
    kind: 'clip',
    provider: 'google',
    cost: 1.5,
  });
  assert.match(
    providersBlock({ id: runId, project_id: projectId }),
    /Media budget for this run: \$5.00; already spent: \$1.50; left: \$3.50/,
  );
});

test('the estimate follows the registry price and unit', () => {
  const at = (provider: ProviderId, model: string, cap: Capability, res: string | null = null) =>
    REGISTRY.find(m => m.provider === provider && m.model === model && m.capability === cap && m.resolution === res)!;
  assert.equal(exampleCost('clip', at('google', 'veo-3.1-fast-generate-preview', 'clip', '1080p')).usd, 0.6);
  assert.equal(exampleCost('voice', at('elevenlabs', 'eleven_v3', 'voice')).usd, 0.08);
  assert.equal(exampleCost('music', at('elevenlabs', 'music_v1', 'music')).usd, 0.15);
  assert.equal(exampleCost('music', at('google', 'lyria-3.5', 'music')).usd, 0.08);
  assert.equal(exampleCost('clip', at('local', 'wan2.2-ti2v-5b', 'clip')).usd, 0);
});

test('a video run gets the block, and a code run gets nothing', () => {
  connect('google', ['clip']);
  setup();
  const run = one<RunRow>('SELECT * FROM runs WHERE id = ?', runId)!;
  const wf = { target: 'video', stages: [] } as unknown as WorkflowDef;
  assert.match(videoBlock(run, wf, 'produce', true), /## Providers/);
  assert.equal(videoBlock(run, { stages: [] } as unknown as WorkflowDef, 'produce', true), '');
});

test('the seed prompts carry the shim contract and the refusal and budget rules', () => {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../seed-workflows/video.yaml');
  const yaml = fs.readFileSync(file, 'utf8').replace(/\s+/g, ' ');
  assert.match(yaml, /friday-media clip\|still\|voice\|music --out public\/gen\/<file> --scene <id>/);
  assert.match(yaml, /over_budget means ask a FRIDAY_QUESTION naming the scene and what it would cost/);
  assert.match(yaml, /vendor_refused means rephrase the prompt once/);
  assert.match(yaml, /no_provider means use the kit/);
  assert.match(yaml, /estimated cost worked out from the prices in the Providers section/);
  assert.ok(!yaml.includes('—'));
});
