import path from 'node:path';
import { one, many, update, parseJson } from '../db.js';
import type { TaskRow, QuestionRow } from '../db/rows.js';
import * as gitops from './gitops.js';
import * as learning from './learning.js';
import { runClaude } from './claude.js';
import { type WorkflowDef } from '../workflow-schema.js';
import { emitState } from '../sse.js';
import { RUNS_DIR } from '../env.js';
import { nowIso, truncate, parseMarker, asRecord, str } from '../util.js';
import { getRun, getStages } from './runner/state.js';
import { emitRunEvent } from './runner/events.js';
import { activeRuns } from './runner/live.js';

// The reflection agent: after a run finishes, ask a cheap model what a future
// agent should know before it hits the same situation again. Its findings land
// as structured lessons in the same table and ranking the failure-learning loop
// (learning.ts) already maintains, tagged `provenance: 'reflection'` so they are
// never confused with a post-mortem's confirmed fix.

const REFLECTION_TIERS: learning.Tier[] = ['project', 'system', 'global'];
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

export async function runReflection(runId: number): Promise<void> {
  const run = getRun(runId)!;
  const wf = parseJson<WorkflowDef>(run.workflow_def, {} as WorkflowDef);
  if (!wf.reflection) return;
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', run.task_id)!;
  const { stat } = await gitops.diffVsBase(run.worktree, run.base_branch!);
  const qas = many<QuestionRow>('SELECT * FROM questions WHERE run_id = ?', run.id);
  const stages = getStages(run);
  const wfStageIds = new Set(wf.stages?.map(s => s.id) ?? []);

  const known = learning.rankLessons(
    {
      project_id: run.project_id,
      stage_id: '',
      workflow_name: run.workflow_name,
      text: `${task.title} ${task.description ?? ''}`,
    },
    30,
  );

  const prompt = [
    "You are Friday's reflection agent. A task run just finished. Extract at most 3 durable lessons a future agent should know.",
    `Task #${task.id}: ${task.title}`,
    'Stage outcomes:',
    ...stages.map(s => `- ${s.title} [${s.status}] ${truncate(s.summary, 300)}`),
    qas.length
      ? 'Human decisions during the run:\n' +
        qas.map(q => `- Q: ${truncate(q.question, 150)} A: ${truncate(q.answer ?? '(unanswered)', 150)}`).join('\n')
      : '',
    stat ? `Diff stat:\n${truncate(stat, 800)}` : '',
    '## Lessons Friday already holds (do not repeat any of these)',
    known.length
      ? known.map(l => `- [L${l.id}] When ${l.situation}: ${truncate(l.rule, 200)}`).join('\n')
      : '(none yet)',
    '## What counts as a lesson',
    'A lesson must be specific to this codebase, this machine, or this tool - not something a competent engineer already knows. It must be checkable: a future agent reading it should be able to tell when it applies and what to do. Phrase it as a situation (when it applies) and a rule (what to do).',
    'Reject: general engineering practice ("write tests", "prefer reuse", "handle errors carefully"), a restatement of the task, anything already in the list above, anything the code itself makes obvious to a reader.',
    'Good: "When the sync stage regenerates package-lock.json against this repo\'s lockfile version, the merge always conflicts - resolve by deleting the lockfile and running `npm install` again, never by editing the conflict markers by hand."',
    'Rejected: "Write tests for new code." - this is general practice, not specific to this codebase.',
    'An empty list is the usual good answer. Most runs teach nothing durable enough to write down.',
    '## Rules',
    '- tier "project": about this codebase or product. tier "system": about this machine or its tooling. tier "global": universal engineering lessons, with no project-specific details.',
    '- keywords: 3-8 lowercase words a task or file name would contain when this applies.',
    `- stage_ids: stage ids from this workflow the lesson applies to, may be empty (valid ids: ${[...wfStageIds].join(', ') || 'none'}).`,
    '- confidence 0.3-0.7: how sure you are this lesson is durable and correct.',
    '- category: one of testing (tests, fixtures, mocks, flakiness, coverage), verification (running the product, evidence, browser and device flows, screenshots), git (branches, merges, conflicts, lockfiles, pull requests), tooling (build, lint, typecheck, CLI, environment, paths, packaging), architecture (where code goes, module boundaries, patterns to mirror), data (schema, migrations, rows, JSON columns, queries), ui (layout, components, copy, accessibility, pixel details), process (how to work: scope, planning, questions, docs, review habits), domain (product and business rules), general (nothing above fits); pick the single best fit.',
    wf.reflection.focus?.length
      ? `- Prefer lessons in these categories: ${wf.reflection.focus.join(', ')}. Anything outside them must be striking to be worth a line.`
      : '',
    'End your reply with a single line, raw JSON, no code fence: FRIDAY_REFLECTION {"lessons":[{"tier":"project","situation":"...","rule":"...","keywords":["..."],"stage_ids":["..."],"confidence":0.6,"category":"testing"}]}',
  ]
    .filter(Boolean)
    .join('\n\n');

  const handle = runClaude({
    cwd: run.worktree,
    prompt,
    outFile: path.join(RUNS_DIR, `run-${runId}-reflection-${Date.now()}.jsonl`),
    model: wf.reflection.model,
    permissionMode: 'default',
    allowedTools: ['Read', 'Glob', 'Grep'],
    maxTurns: 8,
    timeoutMs: 5 * 60 * 1000,
    onEvent: () => {},
  });
  const entry = activeRuns.get(runId);
  if (entry) entry.cancel = handle.cancel;
  const res = await handle.promise;
  if (entry) entry.cancel = null;
  if (res.costUsd) update('runs', runId, { cost_usd: (getRun(runId)!.cost_usd ?? 0) + res.costUsd });

  const parsed = asRecord(parseMarker(res.resultText, 'FRIDAY_REFLECTION'));
  const rawLessons = Array.isArray(parsed.lessons) ? parsed.lessons : [];
  const applied: { tier: learning.Tier; lesson: string }[] = [];

  for (const item of rawLessons.slice(0, 3)) {
    try {
      const raw = asRecord(item);
      const rawTier = str(raw.tier);
      const tier: learning.Tier = REFLECTION_TIERS.includes(rawTier as learning.Tier)
        ? (rawTier as learning.Tier)
        : 'project';
      const situation = str(raw.situation).trim();
      const rule = str(raw.rule).trim();
      if (!situation || !rule) throw new Error('a reflection lesson needs a situation and a rule');
      const keywords = Array.isArray(raw.keywords) ? raw.keywords.map(String) : [];
      const stage_ids = (Array.isArray(raw.stage_ids) ? raw.stage_ids.map(String) : []).filter(id =>
        wfStageIds.has(id),
      );
      const confidence = clamp(Number(raw.confidence) || 0.5, 0.3, 0.7);

      const dup = learning.findSimilar(run.project_id, tier, `${situation} ${rule}`);
      if (dup) {
        const evidence = [...new Set([...dup.evidence, runId])].slice(-20);
        update('lessons', dup.id, {
          times_seen: dup.times_seen + 1,
          evidence: JSON.stringify(evidence),
          updated_at: nowIso(),
        });
      } else {
        // An invalid or missing category falls back to classify() inside
        // upsertLesson, so raw.category is passed through unvalidated here.
        learning.upsertLesson(run.project_id, {
          tier,
          situation,
          rule,
          scope: { stage_ids, workflow: run.workflow_name, keywords },
          confidence,
          provenance: 'reflection',
          evidence: [runId],
          fingerprint: null,
          category: str(raw.category) || null,
        });
      }
      applied.push({ tier, lesson: `When ${situation}: ${rule}` });
    } catch {
      /* one malformed lesson must not lose the others */
    }
  }

  if (applied.length) {
    emitRunEvent(run, { type: 'memory', lessons: applied });
    emitState({ project_id: run.project_id, task_id: run.task_id });
  }
}
