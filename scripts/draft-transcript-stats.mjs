// How often does the AI task editor fail, and on what?
//
// Every "Generate with AI" / "Improve with AI" run streams its session into
// data/runs/task-draft-<id>.jsonl (see services/improve.ts). The task_drafts row
// is deleted the moment the human reviews or dismisses the draft, so those
// transcripts are the only lasting record of what the editor did - this reads
// them back into a failure breakdown.
//
// A transcript that stops with no `result` line is one the wall clock killed:
// runClaude kills the process tree on its deadline, so nothing is ever written.
//
// Usage: node scripts/draft-transcript-stats.mjs [runsDir]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runsDir = process.argv[2] ?? path.join(ROOT, 'data', 'runs');

const files = fs
  .readdirSync(runsDir)
  .filter(f => /^task-draft-\d+\.jsonl$/.test(f))
  .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));

const rows = files.map(file => {
  const lines = fs.readFileSync(path.join(runsDir, file), 'utf8').split('\n').filter(Boolean);
  const tools = {};
  let first = null,
    last = null,
    end = 'killed',
    denied = 0,
    subagent = false,
    cost = 0;
  for (const line of lines) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = e.timestamp ? Date.parse(e.timestamp) : null;
    if (ts) {
      first ??= ts;
      last = ts;
    }
    if (e.type === 'system' && e.subtype === 'permission_denied') denied++;
    if (e.type === 'system' && (e.subtype === 'task_started' || e.subtype === 'task_progress')) subagent = true;
    if (e.type === 'assistant') {
      for (const b of e.message?.content ?? []) if (b.type === 'tool_use') tools[b.name] = (tools[b.name] ?? 0) + 1;
    }
    if (e.type === 'result') {
      end = e.subtype;
      cost = e.total_cost_usd ?? cost;
    }
  }
  return { file, seconds: first && last ? (last - first) / 1000 : null, end, denied, subagent, cost, tools };
});

const pct = n => `${((n / rows.length) * 100).toFixed(0)}%`;
const pad = (s, n) => String(s).padEnd(n);
const quantile = (xs, q) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor(xs.length * q))] : NaN);

console.log(pad('transcript', 24), pad('seconds', 9), pad('ended', 18), pad('denied', 8), pad('subagent', 10), 'tools');
for (const r of rows) {
  console.log(
    pad(r.file, 24),
    pad(r.seconds?.toFixed(1) ?? '?', 9),
    pad(r.end, 18),
    pad(r.denied, 8),
    pad(r.subagent ? 'yes' : '', 10),
    Object.entries(r.tools)
      .map(([k, v]) => `${k}:${v}`)
      .join(' '),
  );
}

const by = fn => rows.filter(fn);
const ok = by(r => r.end === 'success');
const timedOut = by(r => r.end === 'killed');
const maxTurns = by(r => r.end === 'error_max_turns');
const durations = ok
  .map(r => r.seconds)
  .filter(Number.isFinite)
  .sort((a, b) => a - b);

console.log(
  `\n${rows.length} drafts: ${ok.length} succeeded, ${timedOut.length} killed by the wall clock (${pct(timedOut.length)}), ${maxTurns.length} out of turns (${pct(maxTurns.length)})`,
);
console.log(
  `successful drafts took: min ${durations[0]?.toFixed(0)}s, p50 ${quantile(durations, 0.5)?.toFixed(0)}s, p90 ${quantile(durations, 0.9)?.toFixed(0)}s, max ${durations.at(-1)?.toFixed(0)}s`,
);
console.log(`killed drafts ran for: ${timedOut.map(r => r.seconds?.toFixed(0) + 's').join(', ')}`);

const delegated = by(r => r.subagent);
const failed = set => set.filter(r => r.end !== 'success').length;
console.log(`\ndelegated to a subagent: ${delegated.length}/${rows.length}, of which ${failed(delegated)} failed`);
console.log(
  `stayed single-agent:     ${rows.length - delegated.length}/${rows.length}, of which ${failed(by(r => !r.subagent))} failed`,
);
console.log(`hit a permission denial: ${by(r => r.denied > 0).length}/${rows.length}`);

const outside = new Set();
for (const r of rows) for (const t of Object.keys(r.tools)) if (!['Read', 'Glob', 'Grep'].includes(t)) outside.add(t);
console.log(`tools used beyond the Read/Glob/Grep the editor asks for: ${[...outside].sort().join(', ')}`);
