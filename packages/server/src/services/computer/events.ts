import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../env.js';
import { bus } from '../../sse.js';
import { nowIso, redactSecrets } from '../../util.js';

// The operator job transcript: one JSONL file per job, appended to as the job
// goes and mirrored onto the event bus for the job's owner (a user-scoped event,
// since an operator job belongs to a person rather than to a project).

export function jobsDir(): string {
  const dir = path.join(DATA_DIR, 'assistant', 'jobs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function emitJobEvent(job: { id: number; user_id: number }, event: Record<string, unknown>): void {
  // Redact on the serialized form so every string field is covered at once.
  const json = redactSecrets(JSON.stringify({ ts: nowIso(), ...event }));
  try {
    fs.appendFileSync(path.join(jobsDir(), `job-${job.id}.jsonl`), json + '\n');
  } catch {
    /* transcript loss must not kill the job */
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(json) as Record<string, unknown>;
  } catch {
    // A redaction that breaks the JSON must never throw into the job lifecycle.
    parsed = { ts: nowIso(), type: typeof event.type === 'string' ? event.type : 'event', redacted: true };
  }
  bus.emit('job_event', { job_id: job.id, user_id: job.user_id, event: parsed });
}

export function readJobEvents(jobId: number): Record<string, unknown>[] {
  const file = path.join(jobsDir(), `job-${jobId}.jsonl`);
  if (!fs.existsSync(file)) return [];
  const events: Record<string, unknown>[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      events.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      /* skip a corrupt line */
    }
  }
  return events;
}
