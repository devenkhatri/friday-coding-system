import { test } from 'vitest';
import assert from 'node:assert/strict';
import { HttpError } from './util.js';
import {
  enumOf,
  id,
  idList,
  nonEmptyString,
  optionalDate,
  optionalId,
  patchId,
  parseBody,
  parseParams,
  parseQuery,
  trimmedString,
  z,
} from './validate.js';

// The helper's whole job is the message: a route that hand-rolled
// `if (!title) throw new HttpError(400, 'title is required')` must keep saying
// exactly that once the check moves into a schema, and zod's own wording
// ("Invalid input: expected string, received undefined") must never reach a user.

const message = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof HttpError, 'validation failures must be HttpError');
    assert.equal(err.status, 400);
    return err.message;
  }
  throw new Error('expected a validation failure');
};

// ---------- message shapes ----------

test('a missing or blank required field reads as "<field> is required"', () => {
  const schema = z.object({ title: nonEmptyString() });
  assert.equal(
    message(() => parseBody(schema, {})),
    'title is required',
  );
  assert.equal(
    message(() => parseBody(schema, { title: '   ' })),
    'title is required',
  );
  assert.equal(
    message(() => parseBody(schema, { title: null })),
    'title must be a string',
  );
});

test('a wrong type names the type the field wants', () => {
  assert.equal(
    message(() => parseBody(z.object({ title: z.string() }), { title: 7 })),
    'title must be a string',
  );
  assert.equal(
    message(() => parseBody(z.object({ n: z.number() }), { n: 'x' })),
    'n must be a number',
  );
  assert.equal(
    message(() => parseBody(z.object({ b: z.boolean() }), { b: 'yes' })),
    'b must be true or false',
  );
  assert.equal(
    message(() => parseBody(z.object({ o: z.object({}) }), { o: 3 })),
    'o must be an object',
  );
  assert.equal(
    message(() => parseBody(z.object({ a: z.array(z.string()) }), { a: 3 })),
    'a must be an array',
  );
});

test('a value outside an enum lists what is allowed', () => {
  const schema = z.object({ priority: enumOf(['P0', 'P1', 'P2', 'P3']) });
  assert.equal(
    message(() => parseBody(schema, { priority: 'urgent' })),
    'priority must be one of P0, P1, P2, P3',
  );
  assert.equal(
    message(() => parseBody(schema, {})),
    'priority must be one of P0, P1, P2, P3',
  );
});

test('lengths and ranges say the bound they broke', () => {
  assert.equal(
    message(() => parseBody(z.object({ title: nonEmptyString(5) }), { title: 'far too long' })),
    'title must be at most 5 characters',
  );
  assert.equal(
    message(() => parseBody(z.object({ n: z.number().min(1).max(10) }), { n: 50 })),
    'n must be at most 10',
  );
  assert.equal(
    message(() => parseBody(z.object({ n: z.number().min(3) }), { n: 1 })),
    'n must be at least 3',
  );
  assert.equal(
    message(() => parseBody(z.object({ a: z.array(z.number()).min(1) }), { a: [] })),
    'a must have at least one item',
  );
  assert.equal(
    message(() => parseBody(z.object({ a: z.array(z.number()).max(2) }), { a: [1, 2, 3] })),
    'a must have at most 2 items',
  );
});

test('a nested field names its whole path', () => {
  const schema = z.object({ tasks: z.array(z.object({ title: nonEmptyString() })) });
  assert.equal(
    message(() => parseBody(schema, { tasks: [{ title: 'ok' }, {}] })),
    'tasks[1].title is required',
  );
});

test('a body that is not an object at all is named as the request body', () => {
  assert.equal(
    message(() => parseBody(z.object({ a: z.string() }), 'nope')),
    'request body must be an object',
  );
});

test('a bodyless request parses as an empty object', () => {
  assert.deepEqual(parseBody(z.object({ on: z.boolean().default(true) }), undefined), { on: true });
});

test('unknown keys are dropped rather than refused', () => {
  assert.deepEqual(parseBody(z.object({ a: z.string() }), { a: 'x', b: 2, c: null }), { a: 'x' });
});

// ---------- the reusable pieces ----------

test('id coerces a path segment and refuses anything that is not a positive whole number', () => {
  assert.deepEqual(parseParams(z.object({ id }), { id: '42' }), { id: 42 });
  assert.equal(
    message(() => parseParams(z.object({ id }), { id: 'abc' })),
    'id must be a number',
  );
  assert.equal(
    message(() => parseParams(z.object({ id }), { id: '1.5' })),
    'id must be a whole number',
  );
  assert.equal(
    message(() => parseParams(z.object({ id }), { id: '-1' })),
    'id must be greater than 0',
  );
  assert.equal(
    message(() => parseParams(z.object({ id }), {})),
    'id is required',
  );
});

test('optionalId turns null, undefined and the empty string into null', () => {
  const schema = z.object({ workflow_id: optionalId });
  assert.deepEqual(parseBody(schema, { workflow_id: null }), { workflow_id: null });
  assert.deepEqual(parseBody(schema, { workflow_id: '' }), { workflow_id: null });
  assert.deepEqual(parseBody(schema, {}), { workflow_id: null });
  assert.deepEqual(parseBody(schema, { workflow_id: '7' }), { workflow_id: 7 });
  assert.deepEqual(parseBody(schema, { workflow_id: 7 }), { workflow_id: 7 });
  assert.equal(
    message(() => parseBody(schema, { workflow_id: 'nope' })),
    'workflow_id must be a positive integer',
  );
});

test('patchId leaves an absent field alone, and only null or the empty string clear it', () => {
  const schema = z.object({ workflow_id: patchId, assignee_id: patchId });
  assert.deepEqual(parseBody(schema, {}), {});
  assert.deepEqual(parseBody(schema, { workflow_id: 7 }), { workflow_id: 7 });
  assert.deepEqual(parseBody(schema, { workflow_id: '7' }), { workflow_id: 7 });
  assert.deepEqual(parseBody(schema, { workflow_id: null }), { workflow_id: null });
  assert.deepEqual(parseBody(schema, { workflow_id: '' }), { workflow_id: null });
  assert.equal(
    message(() => parseBody(schema, { assignee_id: 'nope' })),
    'assignee_id must be a positive integer',
  );
});

test('trimmedString trims and caps; nonEmptyString also refuses blank', () => {
  assert.deepEqual(parseBody(z.object({ d: trimmedString() }), { d: '  hi  ' }), { d: 'hi' });
  assert.deepEqual(parseBody(z.object({ d: trimmedString(4) }), { d: '  hi  ' }), { d: 'hi' });
  assert.equal(
    message(() => parseBody(z.object({ d: trimmedString(2) }), { d: 'four' })),
    'd must be at most 2 characters',
  );
  assert.deepEqual(parseBody(z.object({ d: nonEmptyString() }), { d: ' x ' }), { d: 'x' });
});

test('idList coerces, deduplicates, and refuses anything that is not a list of ids', () => {
  const schema = z.object({ repo_ids: idList });
  assert.deepEqual(parseBody(schema, { repo_ids: [3, '3', 4] }), { repo_ids: [3, 4] });
  assert.deepEqual(parseBody(schema, { repo_ids: [] }), { repo_ids: [] });
  const expected = 'repo_ids must be an array of numbers';
  assert.equal(
    message(() => parseBody(schema, { repo_ids: 'x' })),
    expected,
  );
  assert.equal(
    message(() => parseBody(schema, { repo_ids: [1, 'x'] })),
    expected,
  );
  assert.equal(
    message(() => parseBody(schema, { repo_ids: [0] })),
    expected,
  );
  assert.equal(
    message(() => parseBody(schema, {})),
    expected,
  );
  assert.deepEqual(parseBody(z.object({ repo_ids: idList.optional() }), {}), {});
});

test('optionalDate accepts a calendar day, clears on empty, and refuses anything else', () => {
  const schema = z.object({ due_date: optionalDate });
  assert.deepEqual(parseBody(schema, { due_date: '2026-09-05' }), { due_date: '2026-09-05' });
  assert.deepEqual(parseBody(schema, { due_date: '' }), { due_date: null });
  assert.deepEqual(parseBody(schema, { due_date: null }), { due_date: null });
  assert.equal(
    message(() => parseBody(schema, { due_date: 'tomorrow' })),
    'due_date must be a date (YYYY-MM-DD)',
  );
});

test('a custom refinement contributes its phrase, with the field in front of it', () => {
  const schema = z.object({ slug: z.string().refine(s => /^[a-z]+$/.test(s), 'must be lowercase letters') });
  assert.equal(
    message(() => parseBody(schema, { slug: 'Nope1' })),
    'slug must be lowercase letters',
  );
});

// ---------- params and query ----------

test('parseQuery coerces query strings the same way', () => {
  const schema = z.object({ before: id, after: id });
  assert.deepEqual(parseQuery(schema, { before: '1', after: '2' }), { before: 1, after: 2 });
  assert.equal(
    message(() => parseQuery(schema, { before: '1' })),
    'after is required',
  );
});
