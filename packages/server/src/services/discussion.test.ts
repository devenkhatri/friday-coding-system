import { test } from 'vitest';
import assert from 'node:assert/strict';
import { ADDRESSED_TO_FRIDAY } from './runner.js';

// The task's thread tells people that a plain comment does not reach a run and
// that "@friday ..." does. That promise is this one regex, so it is worth pinning:
// too loose and an aside to a colleague silently redirects the work, too tight and
// an instruction is quietly dropped.

const addressed = (body: string) => ADDRESSED_TO_FRIDAY.test(body);

test('a comment addressed to Friday is recognised, in the forms people actually type', () => {
  for (const body of [
    '@friday use the new endpoint',
    '@Friday use the new endpoint',
    '@friday: use the new endpoint',
    '@friday, use the new endpoint',
    '  @friday use the new endpoint',
    '@friday\nuse the new endpoint',
  ]) {
    assert.equal(addressed(body), true, `should be addressed: ${JSON.stringify(body)}`);
  }
});

test('an aside about Friday is not an instruction to Friday', () => {
  for (const body of [
    'the client hates the old flow',
    'ask @friday about this in standup', // mid-sentence, not addressed
    'I think friday got this wrong', // no @, just the name
    'we should tell @fridays team', // different handle
    '',
  ]) {
    assert.equal(addressed(body), false, `should not be addressed: ${JSON.stringify(body)}`);
  }
});

test('the prefix is stripped before the instruction is passed on', () => {
  assert.equal('@friday: use the new endpoint'.replace(ADDRESSED_TO_FRIDAY, '').trim(), 'use the new endpoint');
  assert.equal('@friday use the new endpoint'.replace(ADDRESSED_TO_FRIDAY, '').trim(), 'use the new endpoint');
});
