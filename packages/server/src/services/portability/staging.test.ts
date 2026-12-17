import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from '../../util.js';
import { FORMAT, PROJECT_FORMAT } from './bundle.js';
import { stage, read, discard, sweep, IMPORTS_DIR, STAGED_TTL_MS } from './staging.js';

// A file is uploaded once: stage() parses it exactly once and keeps the raw
// bytes on disk under a token, bound to the id of the user who staged it;
// read() is what a preview or a confirm calls to get the payload back, without
// touching the file system twice and without handing it to anyone but that
// user.

const USER = 1;
const OTHER_USER = 2;

function taskBundle(): Buffer {
  return Buffer.from(JSON.stringify({ format: FORMAT, task: { title: 'x' } }));
}

function projectBundle(): Buffer {
  return Buffer.from(JSON.stringify({ format: PROJECT_FORMAT, project: { name: 'x' } }));
}

function expired(status: number, message = 'that upload has expired; choose the file again') {
  return (err: unknown) => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, status);
    assert.equal(err.message, message);
    return true;
  };
}

test('a staged task bundle round-trips through read, keyed by its own token', () => {
  const raw = taskBundle();
  const staged = stage(raw, USER);
  assert.equal(staged.kind, 'task');
  assert.match(staged.token, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(staged.payload.format, FORMAT);

  const reread = read(staged.token, USER);
  assert.deepEqual(reread, staged.payload);
});

test('a staged project bundle is recognised by its own family', () => {
  const staged = stage(projectBundle(), USER);
  assert.equal(staged.kind, 'project');
});

test('a file that is not valid JSON is refused before anything is written to disk', () => {
  assert.throws(
    () => stage(Buffer.from('not json {'), USER),
    (err: unknown) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 400);
      assert.equal(err.message, 'that file is not valid JSON');
      return true;
    },
  );
});

test('a foreign file (valid JSON, no recognised format tag) is refused', () => {
  const cases = [Buffer.from(JSON.stringify({ hello: 'world' })), Buffer.from(JSON.stringify({ format: 'x/1' }))];
  for (const raw of cases) {
    assert.throws(
      () => stage(raw, USER),
      (err: unknown) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 400);
        assert.equal(err.message, 'this file is not a Friday export');
        return true;
      },
    );
  }
});

test('stage does not run the major-version check - a different major still stages, so describe/import can name both versions', () => {
  const staged = stage(Buffer.from(JSON.stringify({ format: 'friday.task/2.0', task: { title: 'x' } })), USER);
  assert.equal(staged.kind, 'task');
});

test('read rejects a token that is not shaped like a uuid, the same way an expired one is rejected', () => {
  assert.throws(() => read('../etc/passwd', USER), expired(410));
});

test('read rejects a well-shaped token nothing was ever staged under', () => {
  assert.throws(() => read('00000000-0000-0000-0000-000000000000', USER), /that upload has expired/);
});

test('read rejects a file older than the fifteen-minute window', () => {
  const staged = stage(taskBundle(), USER);
  const file = path.join(IMPORTS_DIR, `${staged.token}.${USER}.json`);
  const old = new Date(Date.now() - STAGED_TTL_MS - 1000);
  fs.utimesSync(file, old, old);
  assert.throws(() => read(staged.token, USER), /that upload has expired; choose the file again/);
});

test('a token staged by one user is a 410 for another, the same as an expired one', () => {
  const staged = stage(taskBundle(), USER);

  assert.throws(() => read(staged.token, OTHER_USER), expired(410));
  // The uploader can still read their own upload - it was never touched.
  assert.deepEqual(read(staged.token, USER), staged.payload);

  // A wrong-user discard is a silent no-op that leaves the owner's file alone.
  discard(staged.token, OTHER_USER);
  assert.deepEqual(read(staged.token, USER), staged.payload);
});

test('discard removes the file; a second discard of the same token is a harmless no-op', () => {
  const staged = stage(taskBundle(), USER);
  discard(staged.token, USER);
  assert.throws(() => read(staged.token, USER), /that upload has expired/);
  discard(staged.token, USER);
});

test('discard of a malformed token does nothing rather than throwing', () => {
  discard('../not-a-token', USER);
});

test('sweep clears a file past its window and leaves one still within it', () => {
  const fresh = stage(taskBundle(), USER);
  const staleUpload = stage(taskBundle(), USER);
  const staleFile = path.join(IMPORTS_DIR, `${staleUpload.token}.${USER}.json`);
  const old = new Date(Date.now() - STAGED_TTL_MS - 1000);
  fs.utimesSync(staleFile, old, old);

  sweep();

  assert.equal(fs.existsSync(staleFile), false);
  assert.deepEqual(read(fresh.token, USER), fresh.payload);
});
