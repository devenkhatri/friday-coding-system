import { insert, many, one, update } from '../db.js';
import type { DecisionRow, ProjectRow, TaskProposalRow, TaskRow } from '../db/rows.js';
import { projectDir } from '../env.js';
import { log } from '../log.js';
import { emitState } from '../sse.js';
import { HttpError, asRecord, errorMessage, nowIso, parseMarker, str, truncate } from '../util.js';
import * as docs from './docs.js';
import * as push from './push.js';
import { isDriving } from './autopilot.js';
import { activity, getRun } from './runner/state.js';
import { callCounter, MARKER } from './runner/counterCall.js';
import { budgetHit, noteOutcome } from './autopilotBreaker.js';
import * as proposals from './proposals.js';

// docs/autopilot-plan.md, Chunk E3: on a task Autopilot drives, the counter
// agent decides the tasks a stage proposed in a person's place. It accepts a
// proposal through the very accept path a person's button uses, rejects it with
// a reason, folds a duplicate into the task that already covers it, or parks it
// for a person - and it always parks once the feature already holds as many
// tasks as it may, however sure it is. Every verdict is a `decisions` row of
// kind 'proposal', written pending before the agent is asked (so a restart
// asks again) and settled afterwards, exactly like the gate decisions in
// runner/autopilot.ts.

// Proposal ids this process has a call in flight for, so a second dispatch in
// the same window (a switch flipped, a second batch) never asks twice.
const inFlight = new Set<number>();

type Verdict = 'accept' | 'reject' | 'merge' | 'park';

interface Call {
  verdict: Verdict;
  reasoning: string;
  taskId: number | null;
}

// The rows the counter agent should decide for this umbrella: pending, from a
// stage, on a source task Autopilot drives, and not already decided by it -
// unless `again`, which also takes the ones it parked earlier.
function undecided(umbrellaId: number, again: boolean): TaskProposalRow[] {
  return many<TaskProposalRow>(
    `SELECT * FROM task_proposals WHERE umbrella_id = ? AND status = 'pending' AND source = 'stage' ORDER BY id`,
    umbrellaId,
  ).filter(p => {
    if (inFlight.has(p.id) || !isDriving(p.source_task_id)) return false;
    const d = p.decision_id == null ? null : one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', p.decision_id);
    return !d || d.verdict === 'pending' || (again && d.verdict === 'park');
  });
}

// The decisions row for a proposal: the pending one already written, or a new one.
function decisionFor(p: TaskProposalRow): DecisionRow {
  const existing =
    p.decision_id == null ? null : one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', p.decision_id);
  if (existing?.verdict === 'pending') return existing;
  const id = insert('decisions', {
    project_id: p.project_id,
    task_id: p.source_task_id,
    run_id: p.source_run_id,
    question_id: null,
    stage_id: p.source_stage_id,
    kind: 'proposal',
    verdict: 'pending',
    answer: null,
    reasoning: '',
    cost_usd: 0,
    created_at: nowIso(),
    decided_at: null,
  });
  update('task_proposals', p.id, { decision_id: id });
  return one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', id)!;
}

function planText(umbrellaId: number): string {
  const parts = docs
    .plansForUmbrella(umbrellaId)
    .map(d => `### ${d.title}\n${truncate(docs.readText(d), 8_000)}`)
    .filter(Boolean);
  return parts.length ? `## The feature's plan document\n${parts.join('\n\n')}` : '';
}

function prompt(umbrella: TaskRow, batch: TaskProposalRow[]): string {
  const children = many<TaskRow>('SELECT * FROM tasks WHERE parent_id = ? ORDER BY position, id', umbrella.id);
  const others = many<TaskProposalRow>(
    `SELECT * FROM task_proposals WHERE umbrella_id = ? AND status = 'pending' AND source = 'stage' ORDER BY id`,
    umbrella.id,
  ).filter(p => !batch.some(b => b.id === p.id));
  const sourceOf = (id: number) => one<Pick<TaskRow, 'title'>>('SELECT title FROM tasks WHERE id = ?', id)?.title ?? '';
  return [
    `You are Friday's counter agent for proposed tasks, deciding in a person's place. Autopilot drives the feature "${umbrella.title}": while a stage works on one of its tasks it may find work that is outside its scope but necessary, and drafts that work as a proposed task instead of doing it. You decide whether each proposal becomes a real task.`,
    umbrella.description ? `## The feature\n${truncate(umbrella.description, 4_000)}` : '',
    planText(umbrella.id),
    `## Tasks this feature already has\n${
      children.length
        ? children
            .map(
              c =>
                `- #${c.id} [${c.status}] ${c.title}${c.description ? ': ' + truncate(c.description.replace(/\s+/g, ' '), 240) : ''}`,
            )
            .join('\n')
        : '(none yet)'
    }`,
    others.length
      ? `## Other proposals still waiting for a person\n${others.map(o => `- ${o.title}${o.description ? ': ' + truncate(o.description.replace(/\s+/g, ' '), 200) : ''}`).join('\n')}`
      : '',
    `## Proposals to decide\n${batch
      .map(
        p =>
          `- id ${p.id}, proposed by stage "${p.source_stage_id}" of task #${p.source_task_id} "${sourceOf(p.source_task_id)}"${p.blocks_me ? ' (that task cannot continue without it)' : ''}\n  Title: ${p.title}\n  Description: ${p.description || '(none)'}`,
      )
      .join('\n')}`,
    [
      '## How to decide',
      'For each proposal choose one verdict:',
      '- "accept": it is real, necessary work the feature needs, not covered by an existing task or another proposal, and small enough to be a task on its own. It is created as a Ready task under the feature.',
      '- "reject": it is optional polish, out of the feature\'s scope, too vague to act on, or something the proposing task should simply have done itself. Say why in one sentence.',
      '- "merge": an existing task above already covers it (or nearly). Set "task_id" to that task\'s number; the proposal is left on it as a comment.',
      '- "park": you cannot tell, and a wrong call would cost real work. A person then decides.',
      'Check the tasks above for duplicates before accepting, including tasks that are already done. Never accept two proposals that ask for the same work: accept one and merge the other into it after it exists, or reject the second. Read the code read-only if it helps; never edit a file.',
    ].join('\n'),
    [
      '## Protocol (mandatory)',
      'END your final reply with a single line of raw JSON, no code fence, one entry per proposal id above:',
      `${MARKER} {"verdicts":[{"id":<proposal id>,"verdict":"accept|reject|merge|park","reasoning":"one or two sentences a person reads afterwards","task_id":<existing task number, only for merge>}]}`,
    ].join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n');
}

function parseCalls(text: string): Map<number, Call> {
  const out = new Map<number, Call>();
  const list = asRecord(parseMarker(text, MARKER)).verdicts;
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    const rec = asRecord(item);
    const id = Number(rec.id);
    const verdict = str(rec.verdict).trim().toLowerCase();
    if (!Number.isInteger(id) || !['accept', 'reject', 'merge', 'park'].includes(verdict)) continue;
    const taskId = Number(rec.task_id);
    out.set(id, {
      verdict: verdict as Verdict,
      reasoning: truncate(str(rec.reasoning).trim(), 1_500),
      taskId: Number.isInteger(taskId) && taskId > 0 ? taskId : null,
    });
  }
  return out;
}

// Carries a call out through the same functions a person's buttons use. Anything
// that refuses (the feature filled up mid-batch, a dependency still pending, a
// merge target that is not part of the feature) becomes a park that says why.
function apply(p: TaskProposalRow, call: Call): { verdict: DecisionRow['verdict']; answer: string; reasoning: string } {
  const park = (why: string) => ({
    verdict: 'park',
    answer: '',
    reasoning: [call.reasoning, why].filter(Boolean).join(' '),
  });
  const actor = { userId: null, via: 'counter' as const };
  try {
    if (call.verdict === 'accept') {
      const done = proposals.accept(p.id, actor);
      return { verdict: 'approve', answer: `Accepted as task #${done.created_task_id}`, reasoning: call.reasoning };
    }
    if (call.verdict === 'reject') {
      proposals.reject(p.id, actor, call.reasoning || 'Rejected by the counter agent.');
      return { verdict: 'reject', answer: '', reasoning: call.reasoning };
    }
    if (call.verdict === 'merge') {
      if (call.taskId == null) return park('It named no task to merge into, so the proposal is left for a person.');
      proposals.mergeInto(p.id, call.taskId, actor, call.reasoning);
      return { verdict: 'merge', answer: `Merged into task #${call.taskId}`, reasoning: call.reasoning };
    }
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    return park(`It could not be carried out (${err.message}), so the proposal is left for a person.`);
  }
  return { verdict: 'park', answer: '', reasoning: call.reasoning || 'Left for a person.' };
}

function settle(
  p: TaskProposalRow,
  d: DecisionRow,
  v: { verdict: string; answer: string; reasoning: string },
  costUsd: number,
): void {
  update('decisions', d.id, {
    verdict: v.verdict,
    answer: v.answer || null,
    reasoning: v.reasoning || '(no reasoning given)',
    cost_usd: costUsd,
    decided_at: nowIso(),
  });
  const stageTitle = p.source_stage_id;
  activity(p.source_task_id, null, 'autopilot_decided', {
    decision_id: d.id,
    kind: 'proposal',
    verdict: v.verdict,
    stage: stageTitle,
    proposal: p.title,
    reasoning: truncate(v.reasoning, 600),
    ...(v.answer ? { answer: truncate(v.answer, 400) } : {}),
  });
}

// The one session goes through the shared counter plumbing (runner/counterCall.ts),
// filed under the run of the first proposal's source stage: its cost and turns are
// charged to that run, so the feature's turn cap sees them.
async function ask(
  umbrella: TaskRow,
  batch: TaskProposalRow[],
): Promise<{ calls: Map<number, Call>; cost: number; error: string | null }> {
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', umbrella.project_id);
  if (!project) return { calls: new Map(), cost: 0, error: 'the project no longer exists' };
  const first = batch.find(p => p.source_run_id != null);
  const run = first?.source_run_id != null ? getRun(first.source_run_id) : null;
  if (!first || !run) return { calls: new Map(), cost: 0, error: 'the run that proposed these no longer exists' };
  const res = await callCounter({
    run,
    agent: 'counter_proposals',
    prompt: prompt(umbrella, batch),
    cwd: projectDir(project),
    stageId: first.source_stage_id,
    tag: `counter-p${umbrella.id}`,
  });
  if (!res.ok) return { calls: new Map(), cost: res.costUsd, error: truncate(res.error ?? 'its session failed', 300) };
  return { calls: parseCalls(res.text), cost: res.costUsd, error: null };
}

async function decideBatch(umbrellaId: number, ids: number[]): Promise<void> {
  const umbrella = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', umbrellaId);
  const batch = ids.map(id => proposals.getRow(id)).filter((p): p is TaskProposalRow => !!p && p.status === 'pending');
  if (!umbrella || !batch.length) return;
  const decisions = new Map(batch.map(p => [p.id, decisionFor(p)]));

  let calls = new Map<number, Call>();
  let cost = 0;
  let failure: string | null = null;
  // A feature past its turn or hour cap gets no further automatic decisions; the
  // ceiling parks before anything is asked too: no verdict could be carried out.
  // Neither is the counter agent failing, so neither is a breaker strike.
  let struck = true;
  const over = budgetHit(batch[0].source_task_id);
  if (over) {
    failure = over;
    struck = false;
  } else if (proposals.childCount(umbrellaId) >= proposals.MAX_CHILDREN) {
    failure = `The feature already has ${proposals.MAX_CHILDREN} tasks, the most it may hold, so these proposals are left for a person.`;
    struck = false;
  } else {
    const res = await ask(umbrella, batch);
    calls = res.calls;
    cost = res.cost;
    if (res.error) failure = `The counter agent could not decide: ${res.error}`;
  }

  let parked = 0;
  const struckTasks = new Set<number>();
  for (const p of batch.slice().sort((a, b) => a.id - b.id)) {
    const d = decisions.get(p.id)!;
    const fresh = proposals.getRow(p.id);
    let v: { verdict: string; answer: string; reasoning: string };
    if (!fresh || fresh.status !== 'pending') {
      v = { verdict: 'park', answer: '', reasoning: 'A person decided this before the counter agent did.' };
    } else if (!isDriving(p.source_task_id)) {
      v = {
        verdict: 'park',
        answer: '',
        reasoning:
          'Autopilot was switched off while the counter agent was deciding, so the proposal is left for a person.',
      };
    } else if (failure) {
      v = { verdict: 'park', answer: '', reasoning: failure };
    } else {
      const call = calls.get(p.id);
      v = call
        ? apply(p, call)
        : {
            verdict: 'park',
            answer: '',
            reasoning: 'The counter agent gave no verdict for this proposal, so it is left for a person.',
          };
    }
    settle(p, d, v, p.id === batch[0].id ? cost : 0);
    if (v.verdict === 'park' && fresh?.status === 'pending') {
      parked++;
      // The breaker counts a park like the gate decisions do (runner/autopilot.ts):
      // the counter agent could not decide, once per source task.
      if (struck && isDriving(p.source_task_id)) struckTasks.add(p.source_task_id);
    }
  }
  for (const t of struckTasks) noteOutcome(t, 'parked');
  // A park is the moment the proposal becomes a person's after all.
  if (parked) {
    push.notifyProject(umbrella.project_id, {
      title: `Friday needs you · #${umbrella.id} ${truncate(umbrella.title, 40)}`,
      body: `Autopilot left ${parked} proposed task${parked === 1 ? '' : 's'} for you to decide.`,
      url: `/projects/${umbrella.project_id}/board?task=${umbrella.id}`,
      tag: `proposals-${umbrella.id}`,
    });
  }
  emitState({ project_id: umbrella.project_id, task_id: umbrella.id });
}

function dispatch(umbrellaId: number, again: boolean): void {
  const rows = undecided(umbrellaId, again);
  if (!rows.length) return;
  const ids = rows.map(r => r.id);
  for (const id of ids) inFlight.add(id);
  // Off the current stack: the proposals were just recorded inside the stage
  // loop that is about to return, and accepting one wakes the scheduler.
  setImmediate(() => {
    decideBatch(umbrellaId, ids)
      .catch((err: unknown) => {
        log.error(`Autopilot proposal decision for feature ${umbrellaId} failed: ${errorMessage(err)}`);
        for (const id of ids) {
          const p = proposals.getRow(id);
          const d =
            p?.decision_id == null ? null : one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', p.decision_id);
          if (p && d?.verdict === 'pending') {
            settle(
              p,
              d,
              {
                verdict: 'park',
                answer: '',
                reasoning: `The counter agent could not decide: ${truncate(errorMessage(err), 300)}`,
              },
              0,
            );
          }
        }
      })
      .finally(() => {
        for (const id of ids) inFlight.delete(id);
      });
  });
}

/** Hands the new proposals of an umbrella to the counter agent, when Autopilot drives their source. */
export function dispatchProposals(umbrellaId: number): void {
  dispatch(umbrellaId, false);
}

/**
 * After a switch newly drives tasks (runner/autopilot.ts handOpenQuestions):
 * every proposal already waiting on a driven task goes to the counter agent,
 * including ones it parked before.
 */
export function handOpenProposals(projectId: number, taskIds?: number[]): void {
  const umbrellas = many<{ umbrella_id: number; source_task_id: number }>(
    `SELECT DISTINCT umbrella_id, source_task_id FROM task_proposals
     WHERE project_id = ? AND status = 'pending' AND source = 'stage' AND umbrella_id IS NOT NULL`,
    projectId,
  );
  const seen = new Set<number>();
  for (const u of umbrellas) {
    if (taskIds && !taskIds.includes(u.umbrella_id) && !taskIds.includes(u.source_task_id)) continue;
    if (seen.has(u.umbrella_id)) continue;
    seen.add(u.umbrella_id);
    dispatch(u.umbrella_id, true);
  }
}

/** On boot: ask again about every call a restart cut short (a decisions row still pending). */
export function recoverPendingProposals(): void {
  const rows = many<{ umbrella_id: number }>(
    `SELECT DISTINCT p.umbrella_id FROM task_proposals p JOIN decisions d ON d.id = p.decision_id
     WHERE p.status = 'pending' AND d.verdict = 'pending' AND p.umbrella_id IS NOT NULL`,
  );
  for (const r of rows) dispatch(r.umbrella_id, false);
  if (rows.length)
    log.info(`Autopilot: asking the counter agent again about proposals of ${rows.length} feature(s) after restart.`);
}

/** For tests: whether this process is still deciding the given proposal. */
export function isDeciding(proposalId: number): boolean {
  return inFlight.has(proposalId);
}
