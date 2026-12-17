import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { run } from '../db.js';
import * as models from './models.js';

// The Claude model registry. What matters here: an instance that never touched
// the list runs on DEFAULT_MODELS, and the no-key refresh (Health page) folds in
// whatever this build's own registry gained since without disturbing a person's
// own additions or removals - unlike Reset to defaults, which throws the list
// away entirely.

const clear = () => run(`DELETE FROM settings WHERE key = 'models'`);
beforeEach(clear);
afterEach(clear);

test('an instance that never saved a list refreshes to a no-op: it is already DEFAULT_MODELS', () => {
  assert.deepEqual(models.getModels(), models.DEFAULT_MODELS);
  assert.deepEqual(models.refreshDefaultModels(), models.DEFAULT_MODELS);
});

test('refresh adds default models the saved list is missing, keeping custom entries and order', () => {
  const trimmed = models.DEFAULT_MODELS.slice(1);
  models.saveModels([...trimmed, { value: 'claude-my-custom-model', label: 'My model' }]);

  const refreshed = models.refreshDefaultModels();
  // Every entry that was there stays, in place, plus the one default that had been missing.
  assert.deepEqual(refreshed, [
    ...trimmed,
    { value: 'claude-my-custom-model', label: 'My model' },
    models.DEFAULT_MODELS[0],
  ]);
});

test('refresh re-adds a default a person removed, since it cannot tell that apart from one never synced', () => {
  const withoutFirst = models.DEFAULT_MODELS.slice(1);
  models.saveModels(withoutFirst);
  // It comes back, but appended rather than restored to its original spot -
  // refresh only ever adds what is missing, onto the end of what is there.
  assert.deepEqual(models.refreshDefaultModels(), [...withoutFirst, models.DEFAULT_MODELS[0]]);
});

test('refresh is a no-op once the saved list already has every default', () => {
  models.saveModels([...models.DEFAULT_MODELS, { value: 'claude-my-custom-model', label: 'My model' }]);
  const before = models.getModels();
  assert.deepEqual(models.refreshDefaultModels(), before);
});
