import fs from 'node:fs';
import path from 'node:path';
import { bus } from '../../sse.js';
import { RUNS_DIR } from '../../env.js';
import { asRecord, nowIso, str, truncate, redactSecrets } from '../../util.js';

// The run transcript: one JSONL file per run, appended to as the run goes and
// mirrored onto the event bus so open browsers see it live.

export interface EmitRunEventOptions {
  // A transient event reaches the SSE bus like any other, live, but is never
  // appended to the run's JSONL file - the stage chat's text_delta events
  // (docs/task-chat-plan.md step 1): the settled `text` event that follows
  // each burst is the one worth keeping in the transcript.
  transient?: boolean;
}

export function emitRunEvent(
  run: { id: number; task_id: number; project_id: number },
  event: Record<string, unknown>,
  opts: EmitRunEventOptions = {},
): void {
  // Redact on the serialized form so every string field is covered at once,
  // before anything reaches disk or a browser.
  const json = redactSecrets(JSON.stringify({ ts: nowIso(), ...event }));
  if (!opts.transient) {
    try {
      fs.appendFileSync(path.join(RUNS_DIR, `run-${run.id}.jsonl`), json + '\n');
    } catch {
      /* transcript loss must not kill the run */
    }
  }
  const parsedEvent = JSON.parse(json) as Record<string, unknown>;
  bus.emit('run_event', { run_id: run.id, task_id: run.task_id, project_id: run.project_id, event: parsedEvent });
}

// How far from the end of the run file lastActionLine reads. A tool_result
// event (docs/task-chat-plan.md step 1) can be up to ~4KB on its own, truncated
// text included; a handful of those between the last recognised event and the
// end of the file could push it out of a smaller window entirely.
const LAST_ACTION_WINDOW = 65536;

// The most recent human-meaningful transcript event, for the board's live action line.
export function lastActionLine(runId: number): string {
  const f = path.join(RUNS_DIR, `run-${runId}.jsonl`);
  try {
    const size = fs.statSync(f).size;
    const len = Math.min(size, LAST_ACTION_WINDOW);
    const fd = fs.openSync(f, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      const e = asRecord(parsed);
      // Not human-meaningful on its own (the `text` that follows it, or the
      // `tool` call that preceded it, already speak for this moment) - skip
      // past it rather than let it stand in for either.
      if (e.type === 'tool_result') continue;
      if (e.type === 'tool') return `> ${str(e.name)} ${truncate(str(e.detail), 60)}`.trim();
      if (e.type === 'text') return truncate(str(e.text).replace(/\s+/g, ' '), 80);
      if (e.type === 'question') return `Q: ${truncate(str(e.question), 70)}`;
      if (e.type === 'stage_start') return `stage: ${str(e.title ?? e.stage)}`;
      if (e.type === 'note') return truncate(str(e.text), 80);
    }
  } catch {
    /* no transcript yet */
  }
  return '';
}

export function readRunEvents(runId: number): Record<string, unknown>[] {
  const f = path.join(RUNS_DIR, `run-${runId}.jsonl`);
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l): Record<string, unknown> | null => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((e): e is Record<string, unknown> => e !== null);
}

// ---------- marker protocol ----------

export function stripMarkers(text: string): string {
  if (!text) return '';
  return text
    .split('\n')
    .filter(
      l => !/^\s*`{0,3}\s*FRIDAY_(QUESTION|STAGE_RESULT|CHECK_RESULT|REFLECTION|PLAN_QUESTIONS|JOB_RESULT)/.test(l),
    )
    .join('\n')
    .trim();
}
