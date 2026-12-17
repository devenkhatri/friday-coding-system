import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { getSetting, run, setSetting } from '../db.js';
import * as ladder from './modelLadder.js';

// The three rungs a stage can name instead of a model. What matters: a project
// that never chose runs on the defaults, one saved rung leaves the others alone,
// a bad rung is refused before anything is stored, and a settings row that no
// longer passes the rules cannot leave a rung with nothing to run as.

const PROJECT = 41;
const OTHER = 42;
const clear = () => run(`DELETE FROM settings WHERE key LIKE 'model_ladder:%'`);
beforeEach(clear);
afterEach(clear);

test('a project with no setting gets the default ladder', () => {
  assert.deepEqual(ladder.getLadder(PROJECT), {
    think: { model: 'claude-fable-5-1', effort: 'high' },
    build: { model: 'claude-opus-5', effort: 'high' },
    mechanical: { model: 'sonnet', effort: 'medium' },
  });
  assert.deepEqual(ladder.getLadder(PROJECT), ladder.DEFAULT_LADDER);
});

test('one rung can be overridden, and the others keep their defaults', () => {
  const saved = ladder.setLadder(PROJECT, { build: { model: 'opus', effort: 'xhigh' } });
  assert.deepEqual(saved.build, { model: 'opus', effort: 'xhigh' });
  assert.deepEqual(saved.think, ladder.DEFAULT_LADDER.think);
  assert.deepEqual(saved.mechanical, ladder.DEFAULT_LADDER.mechanical);

  // A second save leaves the rung it does not mention exactly as it was.
  ladder.setLadder(PROJECT, { mechanical: { model: 'haiku', effort: '' } });
  assert.deepEqual(ladder.getLadder(PROJECT).build, { model: 'opus', effort: 'xhigh' });
  assert.deepEqual(ladder.getLadder(PROJECT).mechanical, { model: 'haiku', effort: '' });

  // And the ladder belongs to one project, not to the instance.
  assert.deepEqual(ladder.getLadder(OTHER), ladder.DEFAULT_LADDER);
});

test('refuses an unknown rung, a malformed model and an unknown effort, storing nothing', () => {
  assert.throws(() => ladder.setLadder(PROJECT, { turbo: { model: 'opus' } }), /not a rung/);
  assert.throws(() => ladder.setLadder(PROJECT, { think: { model: 'not a model!' } }), /not a valid model/);
  assert.throws(() => ladder.setLadder(PROJECT, { think: { model: '' } }), /not a valid model/);
  assert.throws(
    () => ladder.setLadder(PROJECT, { think: { model: 'opus', effort: 'ultra' } }),
    /effort must be one of/,
  );
  // A refused save stores nothing at all, not even the valid half of it.
  assert.throws(() => ladder.setLadder(PROJECT, { build: { model: 'opus' }, think: { model: '!!' } }), /valid model/);
  assert.equal(getSetting(`model_ladder:${PROJECT}`), null);
  assert.deepEqual(ladder.getLadder(PROJECT), ladder.DEFAULT_LADDER);
});

test('a hand-edited settings row falls back to the default rather than reaching a stage', () => {
  setSetting(`model_ladder:${PROJECT}`, JSON.stringify({ think: { model: '', effort: 'high' }, build: 7 }));
  assert.deepEqual(ladder.getLadder(PROJECT).think, ladder.DEFAULT_LADDER.think);
  assert.deepEqual(ladder.getLadder(PROJECT).build, ladder.DEFAULT_LADDER.build);

  // A model that is still usable but an effort that is not keeps the model and
  // leaves the effort to the CLI.
  setSetting(`model_ladder:${PROJECT}`, JSON.stringify({ think: { model: 'opus', effort: 'ultra' } }));
  assert.deepEqual(ladder.getLadder(PROJECT).think, { model: 'opus', effort: '' });
});
