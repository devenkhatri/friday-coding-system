import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseQuestions, foldAnswers, QUESTIONS_MARKER, MAX_QUESTIONS, MAX_OPTIONS } from './planQuestions.js';

const marker = (obj: unknown) => `Some reply text.\n\n${QUESTIONS_MARKER} ${JSON.stringify(obj)}`;

test('parseQuestions reads a well-formed marker', () => {
  const text = marker({
    questions: [
      { question: 'Which auth strategy?', options: ['JWT', 'Sessions'], recommended: 1, why: 'Simpler to revoke.' },
    ],
  });
  const qs = parseQuestions(text);
  assert.equal(qs.length, 1);
  assert.deepEqual(qs[0], {
    question: 'Which auth strategy?',
    options: ['JWT', 'Sessions'],
    recommended: 1,
    why: 'Simpler to revoke.',
  });
});

test('parseQuestions drops a question with too few options', () => {
  const text = marker({
    questions: [{ question: 'Only one option?', options: ['Just this'], recommended: 0, why: '' }],
  });
  assert.deepEqual(parseQuestions(text), []);
});

test('parseQuestions dedupes options and keeps the recommended index pointed at the right answer', () => {
  const text = marker({
    questions: [{ question: 'Pick one', options: ['A', 'B', 'A', 'C'], recommended: 3, why: 'C is safest.' }],
  });
  const qs = parseQuestions(text);
  assert.deepEqual(qs[0].options, ['A', 'B', 'C']);
  assert.equal(qs[0].recommended, 2, 'recommended must still point at "C" after the duplicate "A" is removed');
});

test('parseQuestions treats an out-of-range or missing recommended index as no preference', () => {
  const text = marker({ questions: [{ question: 'Pick one', options: ['A', 'B'], recommended: 9, why: '' }] });
  assert.equal(parseQuestions(text)[0].recommended, null);
});

test('parseQuestions caps the number of questions and the options per question', () => {
  const questions = Array.from({ length: MAX_QUESTIONS + 5 }, (_, i) => ({
    question: `Q${i}`,
    options: Array.from({ length: MAX_OPTIONS + 5 }, (_, j) => `opt${j}`),
    recommended: 0,
    why: '',
  }));
  const qs = parseQuestions(marker({ questions }));
  assert.equal(qs.length, MAX_QUESTIONS);
  assert.equal(qs[0].options.length, MAX_OPTIONS);
});

test('parseQuestions returns nothing for a reply with no marker', () => {
  assert.deepEqual(parseQuestions('Just a plain reply with no marker at all.'), []);
});

test('foldAnswers appends a resolved section to the plan text', () => {
  const out = foldAnswers('# The plan\n\nDo the thing.', [{ question: 'Which approach?', answer: 'Approach A' }]);
  assert.match(out, /# The plan/);
  assert.match(out, /## Open questions, resolved/);
  assert.match(out, /Which approach\?.*Approach A/s);
});

test('foldAnswers is idempotent: re-folding replaces the previous block instead of stacking another one', () => {
  const first = foldAnswers('# The plan', [{ question: 'Which approach?', answer: 'Approach A' }]);
  const second = foldAnswers(first, [{ question: 'Which approach?', answer: 'Approach B' }]);
  assert.equal((second.match(/## Open questions, resolved/g) ?? []).length, 1);
  assert.match(second, /Approach B/);
  assert.doesNotMatch(second, /Approach A/);
});

test('foldAnswers with no resolved answers returns the plan text unchanged (minus any stale fold block)', () => {
  const withFold = foldAnswers('# The plan', [{ question: 'Which approach?', answer: 'Approach A' }]);
  assert.equal(foldAnswers(withFold, []), '# The plan');
});
