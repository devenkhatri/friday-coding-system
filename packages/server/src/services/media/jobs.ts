import fs from 'node:fs';
import path from 'node:path';
import { many, update } from '../../db.js';
import type { MediaJobRow } from '../../db/rows.js';
import { DATA_DIR } from '../../env.js';
import { log } from '../../log.js';
import { errorMessage } from '../../util.js';
import type { ProviderId } from '@friday/shared';
import { driverFor } from './drivers/index.js';
import { failJob, finishJob, getJob, insertJob, jobCall, type NewJob } from './store.js';
import { MediaError, type DriverJob, type DriverOutcome, type MediaDriver } from './types.js';

// A media job from submit to settled (docs/video-plan.md, Sub-project 4): the
// row goes in as pending, the driver runs, an asynchronous vendor's job id is
// recorded and polled with backoff until it is done or fifteen minutes have
// passed, and the file is saved and delivered. The HTTP request that asked
// waits a little for it (waitForJob) and otherwise answers "still running";
// the shim asks again. On boot, jobs a restart interrupted are resumed from
// their vendor job id, or failed when there is nothing to resume from.

export const POLL = { firstMs: 2_000, maxMs: 20_000, timeoutMs: 15 * 60_000 };

// The interval polling never goes under: the seam's own, or the driver's when
// its vendor documents a slower cadence.
export function pollFloorMs(driver: MediaDriver): number {
  return Math.max(POLL.firstMs, driver.pollMs ?? 0);
}

const JOBS_DIR = path.join(DATA_DIR, 'media', 'jobs');

// Every job this process is driving, so a waiting request can follow it.
const inflight = new Map<number, Promise<void>>();

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function driverJob(row: MediaJobRow): DriverJob {
  return { jobId: row.id, dir: path.join(JOBS_DIR, String(row.id)), model: row.model, call: jobCall(row) };
}

async function pollUntilDone(
  driver: MediaDriver,
  job: DriverJob,
  vendorJobId: string,
  createdAt: string,
  firstDelayMs: number,
): Promise<Extract<DriverOutcome, { status: 'done' }>> {
  if (!driver.poll) throw new MediaError('vendor_timeout', `${driver.id} cannot be asked about a job it accepted.`);
  const deadline = Date.parse(createdAt) + POLL.timeoutMs;
  const floor = pollFloorMs(driver);
  let delay = firstDelayMs;
  for (;;) {
    if (delay > 0) await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
    const outcome = await driver.poll(job, vendorJobId);
    if (outcome?.status === 'done') return outcome;
    if (Date.now() >= deadline) {
      throw new MediaError('vendor_timeout', `${driver.id} had not finished this after fifteen minutes.`);
    }
    delay = Math.min(Math.max(POLL.maxMs, floor), Math.max(floor, delay * 1.5));
  }
}

async function drive(jobId: number, resumeFrom: string | null): Promise<void> {
  const row = getJob(jobId);
  if (!row) return;
  const driver = driverFor(row.provider as ProviderId);
  const job = driverJob(row);
  try {
    if (!driver) throw new MediaError('no_provider', `${row.provider} has no driver on this server.`);
    let vendorJobId = resumeFrom;
    let outcome: DriverOutcome | null = null;
    if (!vendorJobId) {
      outcome = await driver.start(job);
      if (outcome.status === 'running') {
        vendorJobId = outcome.vendorJobId;
        update('media_jobs', jobId, { status: 'running', vendor_job_id: vendorJobId });
      }
    }
    if (vendorJobId) {
      outcome = await pollUntilDone(driver, job, vendorJobId, row.created_at, resumeFrom ? 0 : pollFloorMs(driver));
    }
    if (outcome?.status !== 'done') throw new MediaError('vendor_refused', `${row.provider} returned no file.`);
    await finishJob(getJob(jobId)!, outcome);
  } catch (err) {
    failJob(row, err);
  } finally {
    fs.rmSync(job.dir, { recursive: true, force: true });
  }
}

function launch(jobId: number, resumeFrom: string | null): void {
  const p = drive(jobId, resumeFrom)
    .catch((err: unknown) => log.error(`media job ${jobId} could not be settled`, errorMessage(err)))
    .finally(() => inflight.delete(jobId));
  inflight.set(jobId, p);
}

export function startJob(j: NewJob): number {
  const id = insertJob(j);
  launch(id, null);
  return id;
}

// The job's row once it settles, or as it stands after `ms` if it has not.
export async function waitForJob(jobId: number, ms: number): Promise<MediaJobRow | null> {
  const p = inflight.get(jobId);
  if (p) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([p, new Promise<void>(resolve => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  }
  return getJob(jobId);
}

// Boot: a job still `running` goes back to polling its vendor; one still
// `pending` was inside a driver call the restart cut short, which nothing can
// pick up again, so it fails and the stage asks again.
export function resumeJobs(): number {
  let resumed = 0;
  const open = many<MediaJobRow>(`SELECT * FROM media_jobs WHERE status IN ('pending', 'running') ORDER BY id`);
  for (const row of open) {
    if (inflight.has(row.id)) continue;
    const driver = driverFor(row.provider as ProviderId);
    if (row.status === 'running' && row.vendor_job_id && driver?.poll) {
      launch(row.id, row.vendor_job_id);
      resumed++;
    } else {
      failJob(
        row,
        new MediaError('vendor_timeout', 'The server restarted before this was generated; ask for it again.'),
      );
    }
  }
  if (open.length) log.info(`Media jobs after restart: ${resumed} resumed, ${open.length - resumed} failed.`);
  return resumed;
}

// For tests: resolves once every job this process is driving has settled.
export async function settleAll(): Promise<void> {
  while (inflight.size) await Promise.all([...inflight.values()]);
}
