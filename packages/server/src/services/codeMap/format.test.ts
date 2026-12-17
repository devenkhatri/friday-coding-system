import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAP_DIR, INDEX_FILE, parseHeader, stampHeader, readMap, hasMap } from './format.js';

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-format-'));
}

test('parseHeader reads an area header regardless of attribute order', () => {
  const a = '<!-- friday-map covers=a/,b.ts synced=abc123 -->\n# Title\n';
  const b = '<!-- friday-map synced=abc123 covers=a/,b.ts -->\n# Title\n';
  assert.deepEqual(parseHeader(a), { index: false, covers: ['a/', 'b.ts'], synced: 'abc123' });
  assert.deepEqual(parseHeader(b), { index: false, covers: ['a/', 'b.ts'], synced: 'abc123' });
});

test('parseHeader reads the index form and treats synced=pending as unsynced', () => {
  const text = '<!-- friday-map index synced=pending -->\n# Friday\n';
  assert.deepEqual(parseHeader(text), { index: true, covers: [], synced: null });
});

test('parseHeader requires the header to be the first non-blank line', () => {
  const text = '\n\nSome text first\n<!-- friday-map covers=a/ synced=abc -->\n';
  assert.equal(parseHeader(text), null);
});

test('parseHeader returns null when the file has no header at all', () => {
  assert.equal(parseHeader('# Just a title\n'), null);
});

test('a header round-trips through stampHeader: parse, stamp, parse again', () => {
  const original = '<!-- friday-map covers=a/,b.ts synced=abc123 -->\n# Title\n\nBody text.\n';
  const stamped = stampHeader(original, 'def456');
  assert.deepEqual(parseHeader(stamped), { index: false, covers: ['a/', 'b.ts'], synced: 'def456' });
  assert.ok(stamped.includes('# Title\n\nBody text.'), 'the rest of the file is untouched');
});

test('stampHeader inserts a header with empty covers when the file has none', () => {
  const text = '# Title\n\nBody text.\n';
  const stamped = stampHeader(text, 'abc123');
  assert.deepEqual(parseHeader(stamped), { index: false, covers: [], synced: 'abc123' });
  assert.ok(stamped.includes('# Title\n\nBody text.'));
});

test('stampHeader can insert the index form', () => {
  const stamped = stampHeader('# Friday\n', 'abc123', { index: true });
  assert.deepEqual(parseHeader(stamped), { index: true, covers: [], synced: 'abc123' });
});

test('hasMap and readMap are false/empty with no docs/map folder at all', () => {
  const root = tmpRoot();
  assert.equal(hasMap(root), false);
  assert.deepEqual(readMap(root), { index: null, areas: [] });
});

test('readMap reads the index and area files, sorted, with title, description and covers', () => {
  const root = tmpRoot();
  const dir = path.join(root, MAP_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, INDEX_FILE),
    '<!-- friday-map index synced=abc123 -->\n# Friday\n\nA short two sentence description of the product.\n',
  );
  fs.writeFileSync(
    path.join(dir, 'server-runner.md'),
    [
      '<!-- friday-map covers=packages/server/src/services/runner/,packages/server/src/services/runner.ts synced=abc123 -->',
      '# Server: the runner',
      '',
      '- not a description, a list item',
      '',
      'One paragraph about the runner.',
      '',
      'More text after.',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(dir, 'server-http.md'), '# Server: boot and routes\n\nHow a request enters.\n');
  // Not a map file: the reader only looks at *.md under docs/map/.
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignore me');

  assert.equal(hasMap(root), true);
  const map = readMap(root);

  assert.ok(map.index);
  assert.equal(map.index?.file, 'docs/map/README.md');
  assert.equal(map.index?.title, 'Friday');
  assert.equal(map.index?.description, 'A short two sentence description of the product.');
  assert.equal(map.index?.synced, 'abc123');

  assert.deepEqual(
    map.areas.map(a => a.file),
    ['docs/map/server-http.md', 'docs/map/server-runner.md'],
  );

  const runner = map.areas.find(a => a.file === 'docs/map/server-runner.md');
  assert.equal(runner?.title, 'Server: the runner');
  assert.equal(runner?.description, 'One paragraph about the runner.');
  assert.deepEqual(runner?.covers, ['packages/server/src/services/runner/', 'packages/server/src/services/runner.ts']);
  assert.equal(runner?.synced, 'abc123');

  const http = map.areas.find(a => a.file === 'docs/map/server-http.md');
  assert.equal(http?.title, 'Server: boot and routes');
  assert.equal(http?.description, 'How a request enters.');
  assert.deepEqual(http?.covers, []); // no header at all
  assert.equal(http?.synced, null);
});

test('readMap caps a description at 160 characters and takes only its first line', () => {
  const root = tmpRoot();
  const dir = path.join(root, MAP_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const long = 'x'.repeat(200);
  fs.writeFileSync(path.join(dir, INDEX_FILE), `# Friday\n\n${long}\nsecond line never read\n`);

  const map = readMap(root);
  assert.equal(map.index?.description.length, 160);
  assert.equal(map.index?.description, 'x'.repeat(160));
});

test('a covered path containing "index" does not make an area file the index', () => {
  const h = parseHeader(
    '<!-- friday-map covers=packages/server/src/index.ts,packages/server/src/routes/ synced=abc -->\n# X\n',
  );
  assert.ok(h);
  assert.equal(h.index, false);
  assert.deepEqual(h.covers, ['packages/server/src/index.ts', 'packages/server/src/routes/']);
});
