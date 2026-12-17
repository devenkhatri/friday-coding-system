import { test } from 'vitest';
import assert from 'node:assert/strict';
import { MAX_PROPOSED_DESCRIPTION, MAX_PROPOSED_TITLE, proposedFollowUpFromMarker } from './proposedFollowUp.js';

// Task #140: what a stage result's "proposed_task" is allowed to be, and what
// it reads as when it is anything else. The review card only offers the button
// when this returns something, so "no proposal" has to be the answer for every
// shape that is not a usable one.

test('a title and a description come back as the proposal, trimmed', () => {
  assert.deepEqual(
    proposedFollowUpFromMarker({ title: '  Batch the board refetch  ', description: '  One query per card.\n' }),
    { title: 'Batch the board refetch', description: 'One query per card.' },
  );
});

test('a proposal with no usable title is no proposal at all', () => {
  assert.equal(proposedFollowUpFromMarker({ title: '   ', description: 'Something to do' }), null);
  assert.equal(proposedFollowUpFromMarker({ description: 'Something to do' }), null);
});

test('a result that never mentioned the field proposes nothing', () => {
  assert.equal(proposedFollowUpFromMarker(undefined), null);
  assert.equal(proposedFollowUpFromMarker(null), null);
});

test('a field that is not an object, or whose parts are not strings, proposes nothing', () => {
  assert.equal(proposedFollowUpFromMarker('file a ticket about the slow board'), null);
  assert.equal(proposedFollowUpFromMarker(['a', 'b']), null);
  assert.equal(proposedFollowUpFromMarker({ title: 42, description: 'a number is not a title' }), null);
});

test('a title carries without a description: the ticket can still be named', () => {
  assert.deepEqual(proposedFollowUpFromMarker({ title: 'Batch the board refetch' }), {
    title: 'Batch the board refetch',
    description: '',
  });
});

test('a runaway proposal is capped rather than stored whole on the run row', () => {
  const proposal = proposedFollowUpFromMarker({
    title: 'x'.repeat(MAX_PROPOSED_TITLE + 50),
    description: 'y'.repeat(MAX_PROPOSED_DESCRIPTION + 50),
  });

  assert.equal(proposal?.title.length, MAX_PROPOSED_TITLE);
  assert.ok(
    (proposal?.description.length ?? 0) < MAX_PROPOSED_DESCRIPTION + 50,
    'the description was truncated, not stored whole',
  );
});
