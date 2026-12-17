import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeDirWithRetry } from '../src/fsx.mjs';

function mkdir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-e2e-fsx-'));
  fs.writeFileSync(path.join(dir, 'file.txt'), 'hi');
  return dir;
}

test('removes a normal directory', () => {
  const dir = mkdir();
  removeDirWithRetry(dir, { sleep: () => {} });
  assert.equal(fs.existsSync(dir), false);
});

test('retries then succeeds when the first attempts throw EBUSY', () => {
  const dir = mkdir();
  let calls = 0;
  const logs = [];
  const rm = (target, opts) => {
    calls++;
    if (calls < 3) {
      const err = new Error('busy');
      err.code = 'EBUSY';
      throw err;
    }
    fs.rmSync(target, opts);
  };
  removeDirWithRetry(dir, { rm, sleep: () => {}, log: msg => logs.push(msg) });
  assert.equal(calls, 3, 'failed twice before the third attempt succeeded');
  assert.equal(fs.existsSync(dir), false);
  assert.ok(
    logs.some(l => l.includes('EBUSY') && l.includes('retrying')),
    'logs a line for each retry',
  );
  assert.ok(
    logs.some(l => l.includes('removed') && l.includes('after 3 attempt')),
    'logs a line once removal succeeds after retrying',
  );
});

test('renames the directory aside when every attempt fails', () => {
  const dir = mkdir();
  const logs = [];
  const rm = () => {
    const err = new Error('busy');
    err.code = 'EBUSY';
    throw err;
  };
  removeDirWithRetry(dir, { rm, attempts: 3, sleep: () => {}, log: msg => logs.push(msg) });

  assert.equal(fs.existsSync(dir), false, 'the original directory is gone');
  const parent = path.dirname(dir);
  const base = path.basename(dir);
  const staleEntries = fs.readdirSync(parent).filter(name => name.startsWith(`${base}.stale-`));
  assert.equal(staleEntries.length, 1, 'exactly one stale directory was left behind');

  const staleDir = path.join(parent, staleEntries[0]);
  assert.ok(fs.existsSync(path.join(staleDir, 'file.txt')), 'the stale directory keeps the original contents');
  assert.ok(
    logs.some(l => l.includes('renamed aside')),
    'logs a line when the directory is renamed aside',
  );

  fs.rmSync(staleDir, { recursive: true, force: true });
});

test('an error that is not EBUSY, EPERM or ENOTEMPTY is not retried', () => {
  const dir = mkdir();
  let calls = 0;
  const rm = () => {
    calls++;
    const err = new Error('nope');
    err.code = 'EACCES';
    throw err;
  };
  assert.throws(() => removeDirWithRetry(dir, { rm, sleep: () => {} }), /nope/);
  assert.equal(calls, 1, 'does not retry an unrelated error code');
  fs.rmSync(dir, { recursive: true, force: true });
});
