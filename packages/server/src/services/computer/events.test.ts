import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { bus } from '../../sse.js';
import { emitJobEvent, jobsDir, readJobEvents } from './events.js';

const listeners: Array<(p: unknown) => void> = [];
afterEach(() => {
  for (const l of listeners.splice(0)) bus.off('job_event', l);
});

describe('job events', () => {
  it('appends a line to the job file and emits on the bus with the job and user ids', () => {
    const seen: unknown[] = [];
    const l = (p: unknown) => seen.push(p);
    listeners.push(l);
    bus.on('job_event', l);
    emitJobEvent({ id: 9001, user_id: 7 }, { type: 'status', status: 'running' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ job_id: 9001, user_id: 7, event: { type: 'status', status: 'running' } });
    const lines = fs.readFileSync(path.join(jobsDir(), 'job-9001.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ type: 'status', status: 'running' });
  });

  it('round-trips through readJobEvents and skips a corrupt line', () => {
    emitJobEvent({ id: 9002, user_id: 7 }, { type: 'text', text: 'one' });
    fs.appendFileSync(path.join(jobsDir(), 'job-9002.jsonl'), '{not json\n');
    emitJobEvent({ id: 9002, user_id: 7 }, { type: 'text', text: 'two' });
    expect(readJobEvents(9002).map(e => e.text)).toEqual(['one', 'two']);
    expect(readJobEvents(424242)).toEqual([]);
  });

  it('never throws when redaction breaks the JSON, and emits a marked fallback', () => {
    const seen: Array<{ event: Record<string, unknown> }> = [];
    const l = (p: { event: Record<string, unknown> }) => seen.push(p);
    bus.on('job_event', l);
    try {
      // The password pattern swallows the backslash that escapes the quote, ending the string early.
      expect(() =>
        emitJobEvent({ id: 9003, user_id: 7 }, { type: 'text', text: 'password: abcdef"ghi' }),
      ).not.toThrow();
    } finally {
      bus.off('job_event', l);
    }
    expect(seen[0].event).toMatchObject({ type: 'text', redacted: true });
  });
});
