import type { JobResult } from '@friday/shared';
import { parseMarker, truncate } from '../../util.js';

// The marker line an operator job ends with, and how it is read.

export const MARKER = 'FRIDAY_JOB_RESULT';

export const MAX_SUMMARY = 2000;
const MAX_ITEM = 300;
const MAX_ITEMS = 20;

function stringList(v: unknown): string[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every(x => typeof x === 'string')) return null;
  return v.slice(0, MAX_ITEMS).map(x => truncate(x, MAX_ITEM));
}

export function parseJobResult(text: string | undefined): JobResult | null {
  const raw = parseMarker(text, MARKER);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.status !== 'done' && r.status !== 'failed' && r.status !== 'needs_person') return null;
  if (typeof r.summary !== 'string') return null;
  const verified = stringList(r.verified);
  const assumed = stringList(r.assumed);
  const learned = stringList(r.learned);
  if (!verified || !assumed || !learned) return null;
  return { status: r.status, summary: truncate(r.summary, MAX_SUMMARY), verified, assumed, learned };
}
