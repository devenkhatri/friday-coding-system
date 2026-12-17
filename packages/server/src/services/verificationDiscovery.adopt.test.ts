import { test } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { one } from '../db.js';
import * as memory from './memory.js';
import * as verificationDiscovery from './verificationDiscovery.js';
import { makeProject } from '../test/fixtures.js';

// Boot-time adoption: what a project answered under the old one-field-at-a-time
// questions (bullets in the project tier's verification.md) becomes its recipe
// when the notes are complete, and is otherwise left for discovery.

function projectWithNotes(fields: Array<[string, string]>, verification?: unknown): { id: number } {
  const p = makeProject({ dir: `proj-${crypto.randomUUID()}`, verification });
  const dir = memory.ensureDir('project', { dir: p.dir })!;
  for (const [field, value] of fields)
    memory.appendBullet(dir, 'verification.md', '# Verification\n', 'Jwal', `${field}: \`${value}\``);
  return p;
}

const column = (id: number): Record<string, unknown> | null => {
  const raw = one<{ verification: string | null }>('SELECT verification FROM projects WHERE id = ?', id)!.verification;
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
};

test('complete notes are copied into the column, and none becomes other', () => {
  const web = projectWithNotes([
    ['kind', 'web'],
    ['start', 'npm start'],
  ]);
  const desktop = projectWithNotes([
    ['kind', 'desktop'],
    ['start', 'npm run desktop -- --remote-debugging-port={cdpPort}'],
  ]);
  const android = projectWithNotes([
    ['kind', 'android'],
    ['avd', 'Pixel_9_API_34'],
    ['appId', 'com.example.app'],
  ]);
  const optedOut = projectWithNotes([['kind', 'none']]);
  const other = projectWithNotes([['kind', 'other']]);

  verificationDiscovery.adoptRecordedNotes();

  assert.equal(column(web.id)?.start, 'npm start');
  assert.equal(column(desktop.id)?.kind, 'desktop');
  assert.equal(column(android.id)?.appId, 'com.example.app');
  assert.equal(column(optedOut.id)?.kind, 'other');
  assert.equal(column(other.id)?.kind, 'other');
});

test('incomplete, invalid, cleared and absent notes are ignored', () => {
  const noStart = projectWithNotes([['kind', 'web']]);
  const badDesktop = projectWithNotes([
    ['kind', 'desktop'],
    ['start', 'npm run desktop'],
  ]);
  const halfAndroid = projectWithNotes([
    ['kind', 'android'],
    ['avd', 'Pixel_9_API_34'],
  ]);
  const cleared = projectWithNotes([
    ['kind', 'web'],
    ['start', 'npm start'],
    ['kind', ''],
  ]);
  const noNotes = makeProject({ dir: `proj-${crypto.randomUUID()}` });

  verificationDiscovery.adoptRecordedNotes();

  for (const p of [noStart, badDesktop, halfAndroid, cleared, noNotes]) assert.equal(column(p.id), null);
});

test('a recipe already in the column is never replaced, and a second run changes nothing', () => {
  const existing = projectWithNotes(
    [
      ['kind', 'web'],
      ['start', 'npm run notes'],
    ],
    { kind: 'web', start: 'npm start', ready: '/' },
  );
  const fresh = projectWithNotes([
    ['kind', 'web'],
    ['start', 'npm run dev'],
  ]);

  verificationDiscovery.adoptRecordedNotes();
  const after = [column(existing.id), column(fresh.id)];
  const again = verificationDiscovery.adoptRecordedNotes();

  assert.equal(after[0]?.start, 'npm start');
  assert.equal(after[1]?.start, 'npm run dev');
  assert.equal(again, 0);
  assert.deepEqual([column(existing.id), column(fresh.id)], after);
});
