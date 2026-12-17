import fs from 'node:fs';
import path from 'node:path';
import { one, many, insert, update, parseJson } from '../../db.js';
import type { RunRow, TaskRow } from '../../db/rows.js';
import { runClaude } from '../claude.js';
import { runAs } from '../builtinAgents.js';
import { RUNS_DIR } from '../../env.js';
import { emitState } from '../../sse.js';
import { nowIso, truncate, parseMarker, asRecord, str, errorMessage } from '../../util.js';
import { pairResolution, recurrenceScore, unreflectedIncidents } from './incidents.js';
import { getLesson, listLessons, upsertLesson } from './lessons.js';
import { reinforce } from './reinforcement.js';
import type { Lesson, StageSummary, Tier } from './types.js';

// ---------- post-mortem ----------

// The last human-meaningful lines of a run's transcript, so the post-mortem sees
// what the agent was doing when it failed rather than only the summary.
function transcriptTail(runId: number, stageId: string | null, max = 40): string[] {
  const f = path.join(RUNS_DIR, `run-${runId}.jsonl`);
  if (!fs.existsSync(f)) return [];
  const lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
  const out: string[] = [];
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    const e = asRecord(parsed);
    if (stageId && e.stage && e.stage !== stageId) continue;
    if (e.type === 'tool') out.push(`> ${str(e.name)} ${truncate(str(e.detail), 120)}`.trim());
    else if (e.type === 'text') out.push(truncate(str(e.text).replace(/\s+/g, ' '), 240));
    else if (e.type === 'stage_failed') out.push(`[stage failed] ${truncate(str(e.error) || str(e.summary), 240)}`);
    else if (e.type === 'note') out.push(`[note] ${truncate(str(e.text), 160)}`);
  }
  return out.reverse();
}

export interface PostMortemResult {
  lessons: Lesson[];
  cost_usd: number;
}

// Runs after a terminal state when the run carries unreflected incidents. It sees
// the failure, what fixed it (if anything did), the transcript around it, and the
// lessons that already exist, and returns structured lessons. Non-blocking for
// the caller; costs are still charged to the run.
//
// opts.model is the workflow's reflection model when it has one; without one the
// post-mortem runs as the built-in agent chosen for it in Settings.
export async function postMortem(
  runId: number,
  opts: { model?: string | null; emit?: (event: Record<string, unknown>) => void } = {},
): Promise<PostMortemResult> {
  const run = one<RunRow>('SELECT * FROM runs WHERE id = ?', runId);
  if (!run) return { lessons: [], cost_usd: 0 };
  const incidents = unreflectedIncidents(runId);
  if (!incidents.length) return { lessons: [], cost_usd: 0 };
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', run.task_id);
  const stages = parseJson<StageSummary[]>(run.stages, []);
  const used = parseJson<number[]>(run.lessons_used ?? '[]', [])
    .map(getLesson)
    .filter(Boolean) as Lesson[];
  const existing = listLessons(run.project_id).slice(0, 40);
  const success = run.status === 'done';
  const emit = opts.emit ?? (() => {});

  const incidentLines = incidents.map(i => {
    const rec = recurrenceScore(i.project_id, i.fingerprint);
    return [
      `### Incident ${i.id}: ${i.kind}${i.stage_id ? ` in stage "${i.stage_id}"` : ''}${i.attempt ? ` (attempt ${i.attempt})` : ''}`,
      `Symptom: ${truncate(i.symptom, 900)}`,
      i.resolution
        ? `What fixed it: ${truncate(i.resolution, 900)}`
        : 'What fixed it: nothing yet - the run ended without recovering.',
      rec.runs.length > 1 ? `This same failure has now happened in ${rec.runs.length} runs.` : '',
      `Fingerprint: ${i.fingerprint}`,
    ]
      .filter(Boolean)
      .join('\n');
  });
  const stageIds = [...new Set(incidents.map(i => i.stage_id).filter(Boolean))] as string[];
  const tail = transcriptTail(runId, stageIds.length === 1 ? stageIds[0] : null);

  const prompt = [
    `You are Friday's post-mortem agent. A run of task #${task?.id} "${task?.title}" (workflow "${run.workflow_name}") ${success ? 'succeeded, but only after failures along the way' : `ended in status "${run.status}"`}. Turn each failure below into a lesson that stops the same failure from happening again.`,
    task?.description?.trim() ? `## Task\n${truncate(task.description.trim(), 1200)}` : '',
    '## Stage outcomes',
    ...stages.map(
      s =>
        `- ${s.id} "${s.title}" [${s.status}, ${s.attempts ?? 0} failed attempt(s)] ${truncate(s.summary ?? '', 300)}`,
    ),
    '## Failures to learn from',
    ...incidentLines,
    tail.length ? `## Transcript around the failure (most recent last)\n${tail.join('\n')}` : '',
    used.length
      ? `## Lessons that were already in the prompt (they did not prevent this)\n${used.map(l => `- [${l.id}] When ${l.situation}: ${l.rule}`).join('\n')}`
      : '',
    existing.length
      ? `## Lessons Friday already holds (do not repeat; refine one only if it is wrong)\n${existing.map(l => `- [${l.id}] When ${l.situation}: ${truncate(l.rule, 200)}`).join('\n')}`
      : '',
    '## What a good lesson looks like',
    '- situation: the condition under which the rule applies, specific enough to recognize next time ("running the sync stage when the base branch changed package-lock.json").',
    '- symptom: how the failure shows up (the error text, the wrong behavior), so a future agent can match it. Keep the distinctive words, drop paths and numbers.',
    '- rule: the concrete action that prevents or fixes it. Imperative, one or two sentences, no hedging. If a fix is known, the rule is the fix. If not, the rule is the check that would have caught it earlier.',
    '- stage_ids: which workflow stage ids this applies to (from the outcomes above). keywords: 3-8 lowercase words a task or file name would contain when this applies.',
    '- tier: "project" for this codebase or product, "system" for this machine or its tooling, "global" for universal engineering lessons that mention nothing project-specific.',
    '- confidence 0.3-0.9: how sure you are the rule prevents the failure. 0.8+ only when the fix is confirmed by the run succeeding after it.',
    '- category: one of testing (tests, fixtures, mocks, flakiness, coverage), verification (running the product, evidence, browser and device flows, screenshots), git (branches, merges, conflicts, lockfiles, pull requests), tooling (build, lint, typecheck, CLI, environment, paths, packaging), architecture (where code goes, module boundaries, patterns to mirror), data (schema, migrations, rows, JSON columns, queries), ui (layout, components, copy, accessibility, pixel details), process (how to work: scope, planning, questions, docs, review habits), domain (product and business rules), general (nothing above fits); pick the single best fit.',
    '- One lesson per distinct failure, at most 3. Rate-limit waits, cancellations by the human, and pure flakiness produce no lesson. Never restate an existing lesson; to sharpen one, return it with its fingerprint and the better rule.',
    'You may read files in the working directory to understand the code involved, but keep it short.',
    'End your reply with a single line, raw JSON, no code fence: FRIDAY_LESSONS {"lessons":[{"fingerprint":"...","tier":"project","situation":"...","symptom":"...","rule":"...","stage_ids":["..."],"keywords":["..."],"confidence":0.7,"category":"testing"}]}',
    'An empty list is a valid answer when nothing durable can be learned.',
  ]
    .filter(Boolean)
    .join('\n\n');

  const cwd = run.worktree && fs.existsSync(run.worktree) ? run.worktree : path.join(process.cwd());
  emit({ type: 'note', text: `Post-mortem: learning from ${incidents.length} failure signal(s) in this run.` });
  const agent = opts.model ? { model: opts.model, effort: '' } : runAs('postmortem');
  const res = await runClaude({
    cwd,
    prompt,
    outFile: path.join(RUNS_DIR, `run-${runId}-postmortem-${Date.now()}.jsonl`),
    model: agent.model,
    effort: agent.effort,
    permissionMode: 'default',
    allowedTools: ['Read', 'Glob', 'Grep'],
    maxTurns: 10,
    timeoutMs: 6 * 60 * 1000,
    onEvent: () => {},
  }).promise;
  const cost = res.costUsd ?? 0;
  if (cost)
    update('runs', runId, {
      cost_usd: (one<Pick<RunRow, 'cost_usd'>>('SELECT cost_usd FROM runs WHERE id = ?', runId)?.cost_usd ?? 0) + cost,
    });

  const parsedLessons = asRecord(parseMarker(res.resultText ?? '', 'FRIDAY_LESSONS'));
  const rawLessons = Array.isArray(parsedLessons.lessons) ? parsedLessons.lessons : [];
  const byFp = new Map(incidents.map(i => [i.fingerprint, i]));
  const applied: Lesson[] = [];
  for (const item of rawLessons.slice(0, 3)) {
    try {
      const raw = asRecord(item);
      const fp = str(raw.fingerprint);
      const inc = fp ? byFp.get(fp) : undefined;
      const lesson = upsertLesson(run.project_id, {
        tier: (raw.tier as Tier) ?? 'project',
        situation: raw.situation as string,
        symptom: raw.symptom as string | undefined,
        rule: raw.rule as string,
        scope: {
          stage_ids: (raw.stage_ids as string[] | undefined) ?? (inc?.stage_id ? [inc.stage_id] : stageIds),
          workflow: run.workflow_name,
          keywords: (raw.keywords as string[] | undefined) ?? [],
        },
        confidence: Number(raw.confidence) || (inc?.resolution ? 0.7 : 0.5),
        // Only a fingerprint from this run's incidents may be claimed; anything else is a new lesson.
        fingerprint: inc ? fp : incidents.length === 1 ? incidents[0].fingerprint : null,
        provenance: 'post-mortem',
        evidence: [runId],
        // An invalid or missing category falls back to classify() inside upsertLesson.
        category: str(raw.category) || null,
      });
      applied.push(lesson);
      const target = inc ?? (incidents.length === 1 ? incidents[0] : null);
      if (target) update('incidents', target.id, { lesson_id: lesson.id });
    } catch {
      /* one malformed lesson must not lose the others */
    }
  }
  for (const i of incidents) update('incidents', i.id, { reflected: 1 });
  if (applied.length) {
    emit({
      type: 'lesson',
      lessons: applied.map(l => ({ id: l.id, tier: l.tier, situation: l.situation, rule: l.rule })),
    });
    insert('comments', {
      task_id: run.task_id,
      kind: 'friday',
      user_id: null,
      created_at: nowIso(),
      body:
        `Learned from this run's failure${incidents.length > 1 ? 's' : ''}:\n` +
        applied.map(l => `- When ${l.situation}: ${l.rule}`).join('\n'),
    });
  } else if (!res.ok) {
    emit({ type: 'note', text: `Post-mortem skipped: ${truncate(res.error ?? 'agent failed', 200)}` });
  }
  emitState({ project_id: run.project_id, task_id: run.task_id });
  return { lessons: applied, cost_usd: cost };
}

// Everything the runner does at a terminal state, in one call: pair fixes,
// reinforce, and post-mortem if anything went wrong along the way.
export function settleRun(
  runId: number,
  success: boolean,
  opts: { model?: string | null; emit?: (event: Record<string, unknown>) => void } = {},
): void {
  const run = one<RunRow>('SELECT * FROM runs WHERE id = ?', runId);
  if (!run) return;
  if (success) {
    // Earlier runs of this task that failed are now known to be fixed by this one.
    const stages = parseJson<StageSummary[]>(run.stages, []);
    const summary = stages
      .filter(s => s.summary)
      .map(s => `${s.title}: ${truncate(s.summary, 400)}`)
      .join('\n');
    pairResolution(run, null, `Task completed in run ${runId}.\n${summary}`);
  }
  reinforce(runId, success);
  if (unreflectedIncidents(runId).length) {
    postMortem(runId, opts).catch((err: unknown) =>
      opts.emit?.({ type: 'note', text: `Post-mortem failed: ${truncate(errorMessage(err), 200)}` }),
    );
  }
}

export interface LearningStats {
  lessons: number;
  active: number;
  incidents: number;
  open_incidents: number;
  helped: number;
  // Active lessons this project can see (its own tier plus instance-wide ones),
  // excluding the 'assistant' tier, grouped by category - what the Lessons tab's
  // filter chips count against (docs/memory-categories-plan.md, Phase 4).
  by_category: Record<string, number>;
}

export function stats(projectId: number): LearningStats {
  const l = one<{ n: number; a: number | null; h: number | null }>(
    `SELECT COUNT(*) AS n, SUM(status = 'active') AS a, SUM(times_helped) AS h FROM lessons WHERE project_id = ? OR project_id IS NULL`,
    projectId,
  );
  const i = one<{ n: number; o: number | null }>(
    `SELECT COUNT(*) AS n, SUM(resolution IS NULL) AS o FROM incidents WHERE project_id = ?`,
    projectId,
  );
  const cats = many<{ category: string | null; n: number }>(
    `SELECT category, COUNT(*) AS n FROM lessons
     WHERE (project_id = ? OR project_id IS NULL) AND status = 'active' AND tier != 'assistant'
     GROUP BY category`,
    projectId,
  );
  const by_category: Record<string, number> = {};
  for (const c of cats) by_category[c.category ?? 'general'] = c.n;
  return {
    lessons: l?.n ?? 0,
    active: l?.a ?? 0,
    helped: l?.h ?? 0,
    incidents: i?.n ?? 0,
    open_incidents: i?.o ?? 0,
    by_category,
  };
}
