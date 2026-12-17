import { z } from 'zod';
import { HttpError } from './util.js';

// One place that says what a request looks like.
//
// Routes used to coerce every field by hand - String(x ?? '').trim(), Number(x),
// Array.isArray(...) - and then check it with an ad hoc `if (!x) throw`. That left
// the shape of a request implicit, spread over 145 call sites. A route now declares
// a zod schema and parses through the helpers here, which turn the first failure
// into the same kind of short 400 a hand-written check produced: the field that is
// wrong and what is wrong with it, never zod's own wording.

export { z };

// ---------- turning a zod issue into a sentence ----------

// The value a path points at in the raw input, so a missing field can say
// "is required" instead of "must be a string". zod strips `input` from the
// issues it hands back, so we look it up ourselves.
function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  let cur: unknown = input;
  for (const key of path) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[key];
  }
  return cur;
}

// "repo_ids", "tasks[1].title" - the field as the caller wrote it.
function fieldPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const key of path) {
    if (typeof key === 'number') out += `[${key}]`;
    else out += out ? `.${String(key)}` : String(key);
  }
  return out;
}

function typePhrase(expected: string): string {
  switch (expected) {
    case 'string':
      return 'a string';
    case 'number':
      return 'a number';
    case 'int':
      return 'a whole number';
    case 'bigint':
      return 'a whole number';
    case 'boolean':
      return 'true or false';
    case 'array':
      return 'an array';
    case 'object':
      return 'an object';
    case 'null':
      return 'null';
    case 'date':
      return 'a date';
    default:
      return `a ${expected}`;
  }
}

// A short, human sentence for one issue. Custom issues (`.refine(fn, 'must be ...')`)
// carry the phrase and get the field name put in front of them, which is why every
// custom message in this codebase is written as a bare phrase.
function describeIssue(issue: z.core.$ZodIssue, input: unknown, rootLabel: string): string {
  const field = fieldPath(issue.path);
  const name = field || rootLabel;
  const prefix = `${name} `;

  switch (issue.code) {
    case 'invalid_type':
      if (valueAt(input, issue.path) === undefined) return `${name} is required`;
      return `${prefix}must be ${typePhrase(String(issue.expected))}`;
    case 'too_small': {
      const min = Number(issue.minimum);
      if (issue.origin === 'string')
        return min <= 1 ? `${name} is required` : `${prefix}must be at least ${min} characters`;
      if (issue.origin === 'array')
        return min <= 1 ? `${prefix}must have at least one item` : `${prefix}must have at least ${min} items`;
      return issue.inclusive ? `${prefix}must be at least ${min}` : `${prefix}must be greater than ${min}`;
    }
    case 'too_big': {
      const max = Number(issue.maximum);
      if (issue.origin === 'string') return `${prefix}must be at most ${max} characters`;
      if (issue.origin === 'array') return `${prefix}must have at most ${max} items`;
      return issue.inclusive ? `${prefix}must be at most ${max}` : `${prefix}must be less than ${max}`;
    }
    case 'invalid_value':
      return `${prefix}must be one of ${issue.values.map(v => String(v)).join(', ')}`;
    case 'custom':
      return field ? `${prefix}${issue.message}` : issue.message;
    default:
      return `${prefix}is not valid`;
  }
}

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown, rootLabel: string): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new HttpError(400, describeIssue(issue, input, rootLabel));
}

// ---------- the three entry points ----------

// A bodyless POST reaches Express 5 with no parsed body at all; every route here
// treats that the same as an empty object, so a schema of optional fields still
// applies its defaults instead of failing on the container.
export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  return parseOrThrow(schema, body === undefined ? {} : body, 'request body');
}

// req.params values are always strings; id fields want `id` below, which coerces.
export function parseParams<T>(schema: z.ZodType<T>, params: unknown): T {
  return parseOrThrow(schema, params ?? {}, 'url');
}

export function parseQuery<T>(schema: z.ZodType<T>, query: unknown): T {
  return parseOrThrow(schema, query ?? {}, 'query');
}

// ---------- reusable pieces ----------

const isIdLike = (v: unknown): boolean => {
  if (typeof v !== 'number' && typeof v !== 'string') return false;
  if (typeof v === 'string' && v.trim() === '') return false;
  const n = Number(v);
  return Number.isInteger(n) && n > 0;
};

// A row id, coerced: it arrives as a path segment or a JSON number, and both
// mean the same thing.
export const id: z.ZodType<number> = z.coerce.number().int().positive();

// The same, but where "no id" is a legitimate answer: null, an absent field, and
// the empty string a cleared <select> sends all mean null.
export const optionalId: z.ZodType<number | null> = z
  .unknown()
  .refine(v => v == null || v === '' || isIdLike(v), 'must be a positive integer')
  .transform(v => (v == null || v === '' ? null : Number(v)))
  .default(null);

// For a PATCH body, where an absent field means "leave it alone" and only an
// explicit null or empty string means "clear it". optionalId cannot be reused
// there: its .default(null) makes an absent key read as null, so a partial
// update that only meant to change one field would silently clear the others.
export const patchId: z.ZodType<number | null | undefined> = z
  .unknown()
  .refine(v => v === undefined || v == null || v === '' || isIdLike(v), 'must be a positive integer')
  .transform(v => (v === undefined ? undefined : v == null || v === '' ? null : Number(v)))
  .optional();

export function trimmedString(max?: number): z.ZodString {
  const base = z.string().trim();
  return max === undefined ? base : base.max(max);
}

export function nonEmptyString(max?: number): z.ZodString {
  const base = z.string().trim().min(1);
  return max === undefined ? base : base.max(max);
}

// One custom issue for the whole list rather than one per bad element, so the
// message names the field the caller sent rather than an index inside it.
export const idList: z.ZodType<number[]> = z
  .unknown()
  .refine(v => Array.isArray(v) && v.every(isIdLike), 'must be an array of numbers')
  .transform(v => [...new Set((v as unknown[]).map(Number))]);

export function enumOf<const T extends string>(values: readonly T[]): z.ZodType<T> {
  return z.enum(values as unknown as [T, ...T[]]);
}

// A calendar day as the date input sends it. Empty and null clear it.
export const optionalDate: z.ZodType<string | null> = z
  .unknown()
  .refine(
    v => v == null || v === '' || (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)),
    'must be a date (YYYY-MM-DD)',
  )
  // The refinement above already established this is a YYYY-MM-DD string.
  .transform(v => (v == null || v === '' ? null : (v as string)))
  .default(null);
