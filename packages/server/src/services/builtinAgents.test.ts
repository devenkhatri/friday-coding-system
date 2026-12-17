import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { getSetting, run, setSetting } from '../db.js';
import * as agents from './builtinAgents.js';

// Every AI call that is not a workflow stage, a chat or a whiteboard asks this
// service what to run as. What matters: an untouched agent follows its default,
// a saved choice reaches the call site, a bad choice is refused before it is
// stored, and a stored row that no longer passes the rules cannot leave an
// agent with nothing to run as.

const clear = () =>
  run(`DELETE FROM settings WHERE key IN ('builtin_agents', 'assistant_talk_model', 'assistant_query_model')`);
beforeEach(clear);
afterEach(clear);

test('every agent runs as its default until an admin chooses otherwise', () => {
  assert.deepEqual(agents.runAs('assistant_talk'), { model: 'haiku', effort: 'low' });
  assert.deepEqual(agents.runAs('assistant_query'), { model: 'sonnet', effort: 'low' });
  assert.deepEqual(agents.runAs('fold'), { model: 'sonnet', effort: '' });
  assert.deepEqual(agents.runAs('habits'), { model: 'haiku', effort: '' });
  // code_map defaults to low effort (round two, docs/code-map-plan.md): a
  // housekeeping pass over a diff, not a task worth medium or high by default.
  assert.deepEqual(agents.runAs('code_map'), { model: 'sonnet', effort: 'low' });
  for (const agent of agents.listBuiltinAgents()) assert.deepEqual(agent.choice, agent.defaults, agent.key);
});

test('a saved choice reaches the call site, and an agent not mentioned keeps what it had', () => {
  agents.saveBuiltinAgents({ fold: { model: 'opus', effort: 'high' } });
  assert.deepEqual(agents.runAs('fold'), { model: 'opus', effort: 'high' });
  assert.deepEqual(agents.runAs('habits'), { model: 'haiku', effort: '' });

  agents.saveBuiltinAgents({ habits: { model: 'sonnet', effort: '' } });
  assert.deepEqual(agents.runAs('fold'), { model: 'opus', effort: 'high' });
  assert.deepEqual(agents.runAs('habits'), { model: 'sonnet', effort: '' });

  const listed = agents.listBuiltinAgents().find(a => a.key === 'fold')!;
  assert.deepEqual(listed.choice, { model: 'opus', effort: 'high' });
  assert.deepEqual(listed.defaults, { model: 'sonnet', effort: '' });
});

test('refuses an unknown agent, a malformed model, and an unknown effort, storing nothing', () => {
  assert.throws(() => agents.saveBuiltinAgents({ nope: { model: 'opus' } }), /not a built-in agent/);
  assert.throws(() => agents.saveBuiltinAgents({ fold: { model: 'not a model!' } }), /not a valid model/);
  assert.throws(() => agents.saveBuiltinAgents({ fold: { model: '' } }), /not a valid model/);
  assert.throws(() => agents.saveBuiltinAgents({ fold: { model: 'opus', effort: 'ultra' } }), /effort must be one of/);
  // A refused save stores nothing, not even the valid part of it.
  assert.throws(
    () => agents.saveBuiltinAgents({ habits: { model: 'opus' }, fold: { model: '!!' } }),
    /not a valid model/,
  );
  assert.equal(getSetting('builtin_agents'), null);
  assert.deepEqual(agents.runAs('habits'), { model: 'haiku', effort: '' });
});

test('the voice assistant honours the talk and query settings it had before joining the list', () => {
  setSetting('assistant_talk_model', 'claude-haiku-4-5-20251001');
  setSetting('assistant_query_model', 'opus');
  assert.deepEqual(agents.runAs('assistant_talk'), { model: 'claude-haiku-4-5-20251001', effort: '' });
  assert.deepEqual(agents.runAs('assistant_query'), { model: 'opus', effort: '' });

  // A choice made in Settings wins over the older row.
  agents.saveBuiltinAgents({ assistant_talk: { model: 'sonnet', effort: 'medium' } });
  assert.deepEqual(agents.runAs('assistant_talk'), { model: 'sonnet', effort: 'medium' });
  assert.deepEqual(agents.runAs('assistant_query'), { model: 'opus', effort: '' });
});

test('a stored row that no longer passes the rules falls back to the default', () => {
  setSetting(
    'builtin_agents',
    JSON.stringify({
      fold: { model: '!!' },
      habits: { model: 'opus', effort: 'bogus' },
      discussion: 'opus',
    }),
  );
  assert.deepEqual(agents.runAs('fold'), { model: 'sonnet', effort: '' });
  assert.deepEqual(agents.runAs('habits'), { model: 'opus', effort: '' });
  assert.deepEqual(agents.runAs('discussion'), { model: 'sonnet', effort: '' });

  setSetting('builtin_agents', 'not json');
  assert.deepEqual(agents.runAs('fold'), { model: 'sonnet', effort: '' });
});

test('a reset puts every agent back on its default, the legacy rows included', () => {
  agents.saveBuiltinAgents({ fold: { model: 'opus', effort: 'high' }, memory_optimizer: { model: 'haiku' } });
  setSetting('assistant_talk_model', 'claude-opus-5');
  setSetting('assistant_query_model', 'fable');

  const after = agents.resetBuiltinAgents();
  for (const agent of after) assert.deepEqual(agent.choice, agent.defaults, agent.key);
  assert.deepEqual(agents.runAs('fold'), { model: 'sonnet', effort: '' });
  assert.deepEqual(agents.runAs('assistant_talk'), { model: 'haiku', effort: 'low' });
  assert.deepEqual(agents.runAs('assistant_query'), { model: 'sonnet', effort: 'low' });
  assert.equal(getSetting('assistant_talk_model'), '');
  assert.equal(getSetting('assistant_query_model'), '');
});
