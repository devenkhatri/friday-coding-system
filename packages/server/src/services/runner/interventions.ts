import { many, insert, update, parseJson } from '../../db.js';
import type { RunInterventionRow } from '../../db/rows.js';
import * as taskUpdates from '../taskUpdates.js';
import * as liveSession from '../liveSession.js';
import { type WorkflowDef } from '../../workflow-schema.js';
import { emitState } from '../../sse.js';
import { nowIso, truncate, HttpError } from '../../util.js';
import { activity, getActiveRun, getRun, getStages, saveStages, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';

// ---------- talking to a run while it runs ----------
//
// An intervention is an amendment queued against a run in flight and applied at
// the next stage boundary, where the worktree is between agents and safe to
// rewind. The faster path beside it - a message straight into the stage in
// flight - is messages.ts.

// Which stage does the thinking. Amendments that arrive after it has passed are
// what force the "replan or append" question, because by then the plan of record
// no longer describes the work.
export function planStageIndex(wf: WorkflowDef): number {
  const byId = wf.stages.findIndex(
    s => /plan|reproduce|investigat/i.test(s.id) || /plan|reproduce|investigat/i.test(s.title),
  );
  return byId >= 0 ? byId : -1;
}

// Put a stage and everything after it back to pending. Earlier stages keep their
// summaries and their session ids, so what has already been done is not disowned.
// Everything a reset stage recorded about the run it was part of goes with it:
// its check rounds, the subtasks or repositories it proposed, the report it
// filed and whatever a retarget round left it to carry. A revised Verify must
// not show last round's verdicts (docs/task-chat-plan.md), and a re-run scope
// stage must not still be waiting on repositories from a proposal that no
// longer exists.
export function resetStagesFrom(runId: number, from: number): void {
  const stages = getStages(getRun(runId)!);
  for (let i = from; i < stages.length; i++) {
    stages[i] = {
      ...stages[i],
      status: 'pending',
      summary: '',
      session_id: null,
      attempts: 0,
      pid: null,
      out_file: null,
      out_offset: 0,
      started_at: null,
      finished_at: null,
      rounds: undefined,
      subtasks: undefined,
      report_doc_id: undefined,
      pending_repos: undefined,
      retarget_repos: undefined,
      retarget_carry: undefined,
    };
  }
  saveStages(runId, stages);
}

// Queue an amendment against a run in flight. `mode` is the human's answer to what
// should happen to the work already done, which is why it is asked rather than
// guessed: replanning costs a planning turn and reruns the stages after it, and
// appending leaves the plan of record behind the work.
export function addIntervention(
  taskId: number,
  body: string,
  mode: 'replan' | 'append',
  userId: number | null,
): { queued: boolean; mode: string } {
  const text = String(body ?? '').trim();
  if (!text) throw new HttpError(400, 'say what to add');
  const run = getActiveRun(taskId);
  if (!run) throw new HttpError(400, 'this task has no run in progress; use Quick change instead');

  // Recorded as an update on the ticket rather than folded into the spec text: the
  // spec should describe the work, not accumulate run bookkeeping. A human decides
  // later whether to write this into the description and mark it folded.
  taskUpdates.addUpdate(taskId, text, 'intervention', { runId: run.id, userId });

  insert('run_interventions', {
    run_id: run.id,
    task_id: taskId,
    body: text,
    mode,
    status: 'pending',
    created_by: userId,
    created_at: nowIso(),
  });
  activity(taskId, userId, 'intervention_queued', { mode, body: truncate(text, 200) });
  emitRunEvent(run, {
    type: 'note',
    text: `A change was added to this task; it is applied at the next stage boundary (${mode}).`,
  });
  emitState({ project_id: run.project_id, task_id: run.task_id });
  return { queued: true, mode };
}

// Queue an intervention directly against a known run, bypassing addIntervention's
// "is there an active run for this task" lookup and its task_updates write. Used
// for system-generated fallbacks (no live handle, a write that failed, a message
// the stage never confirmed) where the run is already in hand and may be in the
// middle of ending, so re-deriving "the active run" could miss it.
export function queueAsIntervention(run: RunRow, body: string, createdBy: number | null): void {
  insert('run_interventions', {
    run_id: run.id,
    task_id: run.task_id,
    body,
    mode: 'append',
    status: 'pending',
    created_by: createdBy,
    created_at: nowIso(),
  });
}

// Words held for a stage that will never start: the run ended before it got
// there, or a person passed that stage over. The row is settled as `expired`
// and the stage's chat told so, because a held message that keeps promising
// "delivered when this stage starts" for a stage nothing will ever run is a
// promise Friday cannot keep (docs/task-chat-plan.md). `stageId` names one
// stage (a skip); omitting it takes every stage-addressed row still pending on
// the run (a run ending).
export function expireHeldMessages(run: RunRow, stageId?: string): void {
  const rows = stageId
    ? many<RunInterventionRow>(
        `SELECT * FROM run_interventions WHERE run_id = ? AND status = 'pending' AND stage_id = ? ORDER BY id`,
        run.id,
        stageId,
      )
    : many<RunInterventionRow>(
        `SELECT * FROM run_interventions WHERE run_id = ? AND status = 'pending' AND stage_id IS NOT NULL ORDER BY id`,
        run.id,
      );
  if (!rows.length) return;
  for (const row of rows) {
    update('run_interventions', row.id, { status: 'expired' });
    emitRunEvent(run, {
      type: 'stage_held',
      stage: row.stage_id,
      by: row.created_by,
      text: row.body,
      intervention_id: row.id,
      delivered: false,
      expired: true,
    });
  }
  emitState({ project_id: run.project_id, task_id: run.task_id });
}

// Why no steerable handle exists for this run right now, so the composer can pick
// its own wording instead of rendering a server sentence.
export type NotLiveReason = 'restarted' | 'between_stages' | 'waiting' | 'finished';

interface LiveState {
  live: boolean;
  live_role: string | null;
  roles: string[];
  not_live_reason: NotLiveReason | null;
}

function liveState(run: RunRow): LiveState {
  if (run.status === 'waiting') return { live: false, live_role: null, roles: [], not_live_reason: 'waiting' };
  if (run.status !== 'running') return { live: false, live_role: null, roles: [], not_live_reason: 'finished' };

  const roles = liveSession.liveRoles('run', run.id);
  if (roles.length) {
    return {
      live: true,
      live_role: roles.includes('implementer') ? 'implementer' : roles[0],
      roles,
      not_live_reason: null,
    };
  }

  // Running, but no live handle: either between two stages (nothing spawned yet)
  // or mid-stage on a process this server reattached to rather than started, whose
  // stdin died with the server that spawned it.
  const stages = getStages(run);
  const at = Math.min(Math.max(run.stage_index ?? 0, 0), Math.max(0, stages.length - 1));
  const st = stages[at];
  return {
    live: false,
    live_role: null,
    roles: [],
    not_live_reason: st?.status === 'running' ? 'restarted' : 'between_stages',
  };
}

// The two answers to "what should happen to the work already done", each with the
// stages it would actually rerun on this run at this moment, plus whether the run
// can be talked to right now. The UI asks with these rather than in the abstract,
// so nobody has to hold the workflow in their head.
export function interventionOptions(runId: number): {
  can_replan: boolean;
  plan_stage: string | null;
  current_stage: string | null;
  replan_reruns: string[];
  append_reruns: string[];
} & LiveState {
  const run = getRun(runId);
  if (!run) throw new HttpError(404, 'run not found');
  const live = liveState(run);
  const wf = parseJson<WorkflowDef | null>(run.workflow_def, null);
  if (!wf)
    return { can_replan: false, plan_stage: null, current_stage: null, replan_reruns: [], append_reruns: [], ...live };
  const planIdx = planStageIndex(wf);
  const at = Math.min(run.stage_index ?? 0, wf.stages.length - 1);
  // Before the plan stage has run there is nothing to redo: the points just join
  // the plan being written, so the question is not worth asking.
  const canReplan = planIdx >= 0 && planIdx < at;
  return {
    can_replan: canReplan,
    plan_stage: planIdx >= 0 ? wf.stages[planIdx].title : null,
    current_stage: wf.stages[at]?.title ?? null,
    replan_reruns: canReplan ? wf.stages.slice(planIdx).map(s => s.title) : [],
    // Appending changes nothing that has run; it only reaches the stages still ahead.
    append_reruns: wf.stages.slice(at + 1).map(s => s.title),
    ...live,
  };
}

// Words a person typed into a stage before it started, handed to that stage as
// its own first user turn rather than folded into the brief - so the agent reads
// them as the person talking to it (docs/task-chat-plan.md).
function heldBlock(bodies: string[]): string {
  return [
    '## Sent to this stage before it started',
    ...bodies.map(b => `- ${b}`),
    '',
    'These are instructions for this stage from the people who sent them. Fold them into the work.',
  ].join('\n');
}

// What a run's next stage should do about anything queued against it. Called at
// each stage boundary, where the worktree is between agents and safe to rewind.
// A row that names a stage (the per-stage chat's held messages) waits for that
// exact stage to start and is handed to it as `held`; a row that names none is
// an amendment to the run and behaves as it always has.
export function drainInterventions(
  runId: number,
  wf: WorkflowDef,
  currentStage: number,
): { restartFrom: number | null; held: string | null } {
  const queued = many<RunInterventionRow>(
    `SELECT * FROM run_interventions WHERE run_id = ? AND status = 'pending' ORDER BY id`,
    runId,
  );
  const stageId = wf.stages[currentStage]?.id ?? null;
  const pending = queued.filter(p => !p.stage_id || p.stage_id === stageId);
  if (!pending.length) return { restartFrom: null, held: null };

  const run = getRun(runId)!;
  const planIdx = planStageIndex(wf);
  // Replanning is only meaningful once the plan stage is behind us. Before that the
  // points simply join the plan being written, whatever mode was asked for.
  const wantsReplan = pending.some(p => p.mode === 'replan') && planIdx >= 0 && planIdx < currentStage;
  // A replan sends the run back to an earlier stage, so this stage is not about
  // to start after all: anything held for it keeps waiting for the round when
  // it is.
  const applying = wantsReplan ? pending.filter(p => !p.stage_id) : pending;
  if (!applying.length) return { restartFrom: null, held: null };

  for (const p of applying) {
    update('run_interventions', p.id, { status: 'applied', applied_at: nowIso() });
  }
  const summary = applying.map(p => truncate(p.body, 120)).join('; ');
  activity(run.task_id, null, 'intervention_applied', {
    count: applying.length,
    replanned: wantsReplan,
    body: truncate(summary, 200),
  });
  // Each held row's own event, so the stage's chat can settle the message it is
  // still showing as "delivered when this stage starts".
  const heldBodies: string[] = [];
  for (const p of applying) {
    if (!p.stage_id) continue;
    heldBodies.push(p.body);
    emitRunEvent(run, {
      type: 'stage_held',
      stage: p.stage_id,
      by: p.created_by,
      text: p.body,
      intervention_id: p.id,
      delivered: true,
    });
  }

  if (wantsReplan) {
    resetStagesFrom(runId, planIdx);
    emitRunEvent(run, {
      type: 'note',
      text: `Replanning from "${wf.stages[planIdx].title}" to take in: ${truncate(summary, 200)}`,
    });
    return { restartFrom: planIdx, held: null };
  }
  emitRunEvent(run, {
    type: 'note',
    text: `Folded into the brief for the remaining stages: ${truncate(summary, 200)}`,
  });
  return { restartFrom: null, held: heldBodies.length ? heldBlock(heldBodies) : null };
}
