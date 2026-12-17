import fs from 'node:fs';

// Windows will not unlink a file another process still has open - typically
// a video Playwright's Chromium is still flushing to disk seconds after the
// flow that recorded it reported itself finished (see docs on the ebusy
// investigation: a worker's backgrounded `friday-e2e run` process outlived
// its stage, and the check command's own run collided with it in the same
// evidence directory). `fs.rmSync(dir, { recursive: true, force: true })`
// surfaces that collision as EBUSY, EPERM or ENOTEMPTY and aborts the flow.
//
// removeDirWithRetry retries the removal with a short, growing backoff, and
// if the directory still cannot be removed after every attempt, renames it
// aside so the flow can continue into a fresh directory rather than failing
// outright. The stale directory is left on disk for a human to inspect.
export function removeDirWithRetry(dir, opts = {}) {
  const rm = opts.rm ?? fs.rmSync;
  const rename = opts.rename ?? fs.renameSync;
  const log = opts.log ?? (msg => process.stderr.write(`${msg}\n`));
  const attempts = opts.attempts ?? 10;
  const delayMs = opts.delayMs ?? 250;
  const sleep = opts.sleep ?? (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));

  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      rm(dir, { recursive: true, force: true });
      if (i > 0) log(`removeDirWithRetry: removed ${dir} after ${i + 1} attempt(s)`);
      return;
    } catch (err) {
      lastErr = err;
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(err?.code)) throw err;
      log(`removeDirWithRetry: ${err.code} removing ${dir} (attempt ${i + 1}/${attempts}), retrying`);
      if (i < attempts - 1) sleep(delayMs * (i + 1));
    }
  }

  const stale = `${dir}.stale-${Date.now()}`;
  try {
    rename(dir, stale);
    log(`removeDirWithRetry: could not remove ${dir} (${lastErr?.code}); renamed aside to ${stale}`);
  } catch (renameErr) {
    log(
      `removeDirWithRetry: could not remove ${dir} (${lastErr?.code}) and could not rename it aside either (${renameErr?.code ?? renameErr}); leaving it in place`,
    );
  }
}
