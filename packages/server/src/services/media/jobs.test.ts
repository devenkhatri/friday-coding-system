import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { one } from '../../db.js';
import * as media from '../media.js';
import { FAKE_VENDOR_PREFIX, fakeDriver } from './drivers/fake.js';
import { runwayDriver } from './drivers/runway.js';
import { pollFloorMs } from './jobs.js';
import { cleanupProject, makeMediaJob, makeOwner, makeProject, makeRun, makeTask } from '../../test/fixtures.js';

// Boot resume (docs/video-plan.md, Sub-project 4, "The seam"): a job a restart
// left `running` goes back to polling its vendor and is delivered as if nothing
// had happened; one the vendor has forgotten, or one still `pending` inside a
// driver call, fails so the stage can ask again.

let projectId = 0;
let taskId = 0;
let runId = 0;
let dir = '';

beforeEach(() => {
  projectId = makeProject({ owner: makeOwner().id }).id;
  taskId = makeTask(projectId).id;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-resume-'));
  runId = makeRun(taskId, projectId, null, { status: 'running', worktree: dir }).id;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await media.settleAll();
  cleanupProject(projectId);
  fs.rmSync(dir, { recursive: true, force: true });
});

const clip = { kind: 'clip', req: { prompt: 'a desk', seconds: 3, aspect: '16:9', resolution: null, image: null } };
const row = (id: number) => one<any>('SELECT * FROM media_jobs WHERE id = ?', id)!;

test('a running job is resumed from its vendor job id and delivered; a forgotten or pending one fails', async () => {
  const out = path.join(dir, 'media', 'b-roll.mp4');
  const resumable = makeMediaJob(projectId, taskId, {
    runId,
    kind: 'clip',
    params: clip,
    status: 'running',
    vendorJobId: `${FAKE_VENDOR_PREFIX}41`,
    outPath: out,
    estimate: 0.3,
  }).id;
  const forgotten = makeMediaJob(projectId, taskId, { runId, status: 'running', vendorJobId: 'op-gone' }).id;
  const pending = makeMediaJob(projectId, taskId, { runId, status: 'pending' }).id;

  const resumed = media.resumeJobs();
  await media.settleAll();

  const done = row(resumable);
  const att = one<any>('SELECT * FROM attachments WHERE id = ?', done.attachment_id);
  assert.deepEqual(
    {
      resumed,
      done: [done.status, done.out_path, done.seconds, done.cost_usd],
      file: fs.readFileSync(out).subarray(4, 8).toString('latin1'),
      evidence: [att.owner_kind, att.owner_id, att.kind, att.run_id, att.media_type],
      forgotten: [row(forgotten).status, row(forgotten).error_code],
      pending: [row(pending).status, row(pending).error_code],
      spent: media.runSpend(runId),
    },
    {
      // Both running jobs go back to their vendor; the forgotten one fails on its answer.
      resumed: 2,
      done: ['done', out, 3, 0],
      file: 'ftyp',
      evidence: ['task', taskId, 'evidence', runId, 'video/mp4'],
      forgotten: ['failed', 'vendor_timeout'],
      pending: ['failed', 'vendor_timeout'],
      spent: 0,
    },
  );
});

test('a job still running past the fifteen-minute limit fails as vendor_timeout on resume', async () => {
  // The vendor keeps saying it is still working on it.
  const poll = vi.spyOn(fakeDriver, 'poll').mockResolvedValue(null);
  const stale = makeMediaJob(projectId, taskId, {
    runId,
    kind: 'clip',
    params: clip,
    status: 'running',
    vendorJobId: `${FAKE_VENDOR_PREFIX}still-going`,
    createdAt: new Date(Date.now() - media.POLL.timeoutMs - 60_000).toISOString(),
  }).id;

  media.resumeJobs();
  await media.settleAll();

  assert.deepEqual([row(stale).status, row(stale).error_code, poll.mock.calls.length], ['failed', 'vendor_timeout', 1]);
});

test("polling honours a driver's own interval: Runway declares 5 s, the fake driver keeps the seam default", () => {
  assert.deepEqual(
    [pollFloorMs(runwayDriver), pollFloorMs(fakeDriver), pollFloorMs({ ...fakeDriver, pollMs: 500 })],
    [5_000, media.POLL.firstMs, media.POLL.firstMs],
  );
});
