import { test, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codeMapBlock } from './codeMapBlock.js';
import { MAP_DIR, INDEX_FILE } from '../codeMap/format.js';

// Round two, step 3 (docs/code-map-plan.md): the covers suffix on an area
// line stays short no matter how many paths the area covers, and the block
// gains a trailing stage-specific ask only for the stages the plan names.
// Unit-level, against a plain directory rather than a real git repo or a run
// fixture - codeMapBlock only ever reads docs/map/ off disk.

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemapblock-'));
  made.push(dir);
  return dir;
}

function writeIndex(root: string, body: string): void {
  const dir = path.join(root, MAP_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, INDEX_FILE), `<!-- friday-map index synced=abc -->\n${body}\n`);
}

function writeArea(root: string, filename: string, body: string, covers: string[]): void {
  const dir = path.join(root, MAP_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), `<!-- friday-map covers=${covers.join(',')} synced=abc -->\n${body}\n`);
}

test('an area covering 30 paths gets a covers suffix of at most three prefixes, folders before files, under 200 characters', () => {
  const dir = tmpRepo();
  writeIndex(dir, '# Repo\n\nWhat it is.');
  const covers = [
    ...Array.from({ length: 5 }, (_, i) => `packages/server/src/services/area-${i}/`),
    ...Array.from({ length: 25 }, (_, i) => `packages/server/src/services/file-${i}.ts`),
  ];
  writeArea(dir, 'big.md', '# Big area\n\nCovers a lot.', covers);

  const block = codeMapBlock([{ dir }]);
  const line = block.split('\n').find(l => l.startsWith('- docs/map/big.md'))!;
  assert.ok(line, 'the area line is present');
  assert.ok(line.length < 200, `line of ${line.length} chars stays under 200`);
  assert.match(
    line,
    /covers packages\/server\/src\/services\/area-0\/, packages\/server\/src\/services\/area-1\/, packages\/server\/src\/services\/area-2\/ and 27 more$/,
    'three folder prefixes are shown before any file, the rest are just counted',
  );
});

test('an area covering three paths or fewer lists every one of them, with no "more" count', () => {
  const dir = tmpRepo();
  writeIndex(dir, '# Repo\n\nWhat it is.');
  writeArea(dir, 'small.md', '# Small area\n\nCovers a little.', ['src/a/', 'src/b.ts']);

  const block = codeMapBlock([{ dir }]);
  const line = block.split('\n').find(l => l.startsWith('- docs/map/small.md'))!;
  assert.ok(line.endsWith('- covers src/a/, src/b.ts'), 'both prefixes are shown, in order, with no count appended');
});

test('the stage ask names "Map areas read" for plan and investigate, and tells implement, fix and reproduce to open it first', () => {
  const dir = tmpRepo();
  writeIndex(dir, '# Repo\n\nWhat it is.');

  for (const stageId of ['plan', 'investigate']) {
    const block = codeMapBlock([{ dir }], { stageId });
    assert.match(block, /Map areas read: <file>, <file>/, `${stageId} is asked to name the areas it read`);
  }

  for (const stageId of ['implement', 'fix', 'reproduce']) {
    const block = codeMapBlock([{ dir }], { stageId });
    assert.match(
      block,
      /If an earlier stage of this run named `Map areas read:`, open those files before anything else\./,
      `${stageId} is told to open what an earlier stage named`,
    );
    assert.doesNotMatch(block, /Map areas read: <file>, <file>/, `${stageId} is not itself asked to name areas`);
  }

  for (const stageId of ['verify', undefined]) {
    const block = codeMapBlock([{ dir }], { stageId });
    assert.doesNotMatch(block, /Map areas read/, `${stageId ?? '(no stage id)'} gets no stage ask`);
    assert.doesNotMatch(
      block,
      /open those files before anything else/,
      `${stageId ?? '(no stage id)'} gets no stage ask`,
    );
  }
});
