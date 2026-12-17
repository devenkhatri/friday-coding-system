import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as live from './liveFrames.js';

// The live view's server side: the flow helper's note and frame under the
// run's live directory, answered while fresh and gone when the stage ends.

test('a fresh note with its frame is the live view; a stale one, a missing frame, or nothing at all is not', () => {
  const dir = live.prepare(91_001);
  assert.equal(live.read(91_001), null, 'nothing yet');

  fs.writeFileSync(path.join(dir, 'latest.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
  fs.writeFileSync(
    path.join(dir, 'latest.json'),
    JSON.stringify({ flow: 'Menu opens', step: 'Click the avatar', at: new Date().toISOString(), ext: 'jpg' }),
  );
  const fresh = live.read(91_001);
  assert.deepEqual(
    [fresh?.flow, fresh?.step, fresh?.ext, live.framePath(91_001)?.type],
    ['Menu opens', 'Click the avatar', 'jpg', 'image/jpeg'],
  );

  fs.writeFileSync(
    path.join(dir, 'latest.json'),
    JSON.stringify({ flow: 'Menu opens', step: 'Done', at: new Date(Date.now() - 60_000).toISOString(), ext: 'jpg' }),
  );
  assert.equal(live.read(91_001), null, 'a minute-old note is over');

  fs.writeFileSync(
    path.join(dir, 'latest.json'),
    JSON.stringify({ flow: 'On device', step: 'Tap', at: new Date().toISOString(), ext: 'png' }),
  );
  assert.equal(live.read(91_001), null, 'a note without its frame is not a view');
  fs.writeFileSync(path.join(dir, 'latest.png'), Buffer.from([0x89, 0x50]));
  assert.equal(live.framePath(91_001)?.type, 'image/png');

  live.clear(91_001);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(live.read(91_001), null);
});
