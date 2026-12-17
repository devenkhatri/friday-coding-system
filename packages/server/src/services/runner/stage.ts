import fs from 'node:fs';
import path from 'node:path';
import { one, many, update } from '../../db.js';
import { chargeTurns } from '../usage.js';
import type { RepoRow, TaskRow } from '../../db/rows.js';
import * as worktreeGuard from '../worktreeGuard.js';
import * as mcpService from '../mcp.js';
import * as learning from '../learning.js';
import * as docs from '../docs.js';
import { runClaude, type ClaudeResult } from '../claude.js';
import * as liveSession from '../liveSession.js';
import * as planQuestions from '../planQuestions.js';
import type { PlanQuestion } from '../planQuestions.js';
import { type WorkflowDef, type StageDef } from '../../workflow-schema.js';
import { RUNS_DIR } from '../../env.js';
import { nowIso, truncate, parseMarker, asRecord, str } from '../../util.js';
import { emitState } from '../../sse.js';
import {
  getRun,
  getStages,
  saveStages,
  saveStagesQuiet,
  type RoundState,
  type RunRow,
  type SubtaskProposal,
} from './state.js';
import { emitRunEvent, stripMarkers } from './events.js';
import { DeltaCoalescer } from './deltaCoalescer.js';
import { activeRuns } from './live.js';
import { buildStagePrompt } from './prompts.js';
import { collectEvidence } from './evidence.js';
import { withCutEvidence } from './videoWorkspace.js';
import { stageMediaEnv } from './stageMediaEnv.js';
import { createQuestion } from './questions.js';
import { settleStage, restartProduct, startStageApp, type StageCtx } from './stageApp.js';
import { loginFromMarker, scrubLogin } from './stageLogin.js';
import * as verificationDiscovery from '../verificationDiscovery.js';
import { runCheck, type CheckVerdict } from './checks.js';
import { takeBaseline } from './baseline.js';
import { expireRunMessages, noteMessageDelivery } from './messages.js';
import { workspaceLayout } from './workspace.js';
import { matchRetargetGroups, type RetargetGroup } from './retarget.js';
import { effortLevelOf, resolveStage, shiftForTask, SHIFT_BY_EFFORT_LEVEL, type ResolvedStage } from './rungs.js';
import type { EffortLevel } from '@friday/shared';
import { subtasksFromMarker } from './leadSpawn.js';
import { proposedFollowUpFromMarker } from './proposedFollowUp.js';
import { intakeStageProposals } from './proposalIntake.js';
import { recordFollowUp } from '../proposals.js';

// One stage of a run: the worker session, its retries, its check rounds and the
// product under test it may need. Everything that happens between "the stage
// starts" and "the stage has an outcome" lives here; execute() (lifecycle.ts)
// only decides what to do with that outcome.

export interface ResumeCtx {
  text: string;
  // docs/task-chat-plan.md: set when `text` is not a resumed session's user turn
  // but words a person typed into this stage before it started, drained at its
  // boundary (interventions.ts). A stage that has never run has no session to
  // resume, so it still gets its full brief and carries the words at the end of
  // it; a stage that does have one treats them as the turn, like any resume.
  held?: boolean;
}
export interface AttachInfo {
  pid: number | null;
  outFile: string;
  offset: number;
}
export interface StageOutcome {
  // 'retarget' (docs/product-tasks-plan.md, Phase 4b): a project-scope
  // stage's check round named a repository with a live child run instead of
  // (or as well as) something to fix in the stage's own agent - see
  // `retarget` below. lifecycle.ts's execute() hands this to
  // retarget.ts's retargetBlock instead of treating the stage as settled.
  outcome: 'done' | 'waiting' | 'canceled' | 'retarget';
  fullText: string;
  planQuestions?: PlanQuestion[];
  // project-scope stages only (docs/product-tasks-plan.md, Phase 2c): the ids,
  // in this project, of the repositories a finished stage's "repos" result
  // named as needing changes for this task. Undefined when the stage's result
  // carried no "repos" array at all - never confused with an empty array,
  // which means the stage named the field but every name in it was unknown.
  repos?: number[];
  // project-scope stages only (docs/product-tasks-plan.md, Phase 5c): the
  // subtasks a finished stage's "subtasks" result proposed instead of - or,
  // when it named both, instead of - repositories to fan out to. Undefined
  // when the stage named none; lifecycle.ts's execute() is the one that acts
  // on it, once this stage's own gate (if any) is approved.
  subtasks?: SubtaskProposal[];
  // outcome 'retarget' only: the findings grouped by the repository they
  // named, the round that produced them, and the check's own round budget -
  // so retargetBlock can brief each repository with the same "round X of Y"
  // framing an ordinary rejection would have used.
  retarget?: { groups: RetargetGroup[]; round: number; rounds: number };
}

// What carries across the attempts of one stage. attempts (the retry budget)
// lives on the stage row; everything here is local to this call, which is why a
// human resume starts the check rounds and the back-offs over.
interface AttemptState {
  resume: string | null;
  prompt: string;
  lastSummary: string;
  attachInfo: AttachInfo | null;
  backoffs: number;
  maxTurnResumes: number;
  rejections: number;
  lastCheckKey: string | null;
  escalated: boolean;
}

function makeCtx(runId: number, wf: WorkflowDef, stageIndex: number, run: RunRow): StageCtx {
  return {
    runId,
    wf,
    stageIndex,
    stage: wf.stages[stageIndex],
    run,
    app: null,
    appSettings: null,
    appSlotRelease: null,
    stageEnv: stageMediaEnv(run, wf.stages[stageIndex].id),
    st: () => getStages(getRun(runId)!)[stageIndex],
    patchStage: (patch, quiet = false) => {
      const r = getRun(runId)!;
      const stages = getStages(r);
      Object.assign(stages[stageIndex], patch);
      (quiet ? saveStagesQuiet : saveStages)(runId, stages);
    },
  };
}

// What this attempt runs as. A stage that names a `rung` reads the project's
// ladder here, as the stage starts, so a change in Settings reaches the next
// stage to begin rather than needing a workflow edit (rungs.ts). The stage's own
// effort runs its first attempt, same as its own model does. Once the check has
// rejected the work, the worker comes back on the stronger model or effort the
// check's escalation names, if any; an escalation that names a model but not an
// effort still keeps the resolved effort rather than dropping to the CLI
// default, and either still wins over the rung.
// The task's effort level is read here too, for the same reason: light shifts
// the rung down a step, deep shifts it up, and the level that did it goes on the
// stage_start event so the timeline can say which one produced the choice.
interface StageWorker extends ResolvedStage {
  effortLevel: EffortLevel;
}

function workerFor(stage: StageDef, escalated: boolean, run: RunRow): StageWorker {
  const effortLevel = effortLevelOf(run.task_id);
  const base = resolveStage(stage, run.project_id, SHIFT_BY_EFFORT_LEVEL[effortLevel]);
  return {
    model: escalated && stage.check?.escalate?.model ? stage.check.escalate.model : base.model,
    effort: (escalated && stage.check?.escalate?.effort) || base.effort,
    rung: base.rung,
    effortLevel,
  };
}

// Every worktree a project-scope run's task workspace holds, read straight
// from the database rather than through openWorkspace: the workspace was
// already opened once, before this run's first stage started, and computing
// this on every attempt must not shell out to git each time.
function projectWorktrees(run: RunRow): string[] {
  return workspaceLayout(run.task_id)
    .repos.map(r => r.worktree)
    .filter((w): w is string => w !== null);
}

// Where a stage's agent actually runs: the run's own worktree for an ordinary
// repo-scope stage, or the whole task workspace - with every worktree it holds
// named for the CLI (--add-dir) and the guard - for a project-scope one
// (docs/product-tasks-plan.md, Phase 2c). `run.workspace` is the source of
// truth for the cwd; `run.worktree` is only a fallback for a lead run row that
// somehow has no workspace recorded, since the column itself is NOT NULL.
function launchTarget(run: RunRow): { cwd: string; addDirs: string[] | undefined; settingsFile: string | undefined } {
  if (run.scope !== 'project') {
    return { cwd: run.worktree, addDirs: undefined, settingsFile: worktreeGuard.settingsFor(run.worktree) };
  }
  const cwd = run.workspace ?? run.worktree;
  // The stage's own instructions point it at this file for its longer report
  // (workspaceRulesBlock in prompts.ts); the directory has to exist before the
  // agent's first turn, not only if it happens to write into it, and creating
  // it here is idempotent so every attempt can call this unconditionally.
  fs.mkdirSync(path.join(cwd, '.friday', 'out'), { recursive: true });
  const worktrees = projectWorktrees(run);
  return { cwd, addDirs: worktrees, settingsFile: worktreeGuard.settingsFor(worktrees) };
}
// One worker session: spawned fresh, resumed, or reattached to a process this
// server did not start. Returns once that process is gone, with the run's cancel
// entry so the caller can tell an exit from an abort.
async function spawnAttempt(
  ctx: StageCtx,
  state: AttemptState,
): Promise<{ res: ClaudeResult; entry: { cancel: (() => void) | null; canceled: boolean } | undefined }> {
  const { runId, run, stage } = ctx;
  const attachInfo = state.attachInfo;
  // Resolved once for this attempt: the same model and effort go on the
  // timeline, into the CLI, and onto the stage row.
  const worker = workerFor(stage, state.escalated, run);
  let outFile: string;
  let timeoutMs = stage.timeoutMin * 60 * 1000;
  if (attachInfo) {
    outFile = attachInfo.outFile;
    const startedAt = ctx.st().attempt_started_at ? new Date(ctx.st().attempt_started_at!).getTime() : Date.now();
    timeoutMs = Math.max(60_000, timeoutMs - (Date.now() - startedAt));
    emitRunEvent(run, { type: 'note', text: `Server restarted; reattached to the running "${stage.title}" stage.` });
  } else {
    outFile = path.join(RUNS_DIR, `run-${runId}-${stage.id}-a${ctx.st().attempts + 1}-${Date.now()}.jsonl`);
    ctx.patchStage(
      { pid: null, out_file: outFile, out_offset: 0, attempt_started_at: nowIso(), model: worker.model },
      true,
    );
    // The timeline says what this stage resolved to, every time - not only when
    // a failed check round escalated it (docs/workflow-simplification-plan.md,
    // Phase 3): with a ladder in play, "on opus at high effort" is the answer to
    // "why is this stage running as that", and the rung names where it came from.
    emitRunEvent(run, {
      type: 'stage_start',
      stage: stage.id,
      title: stage.title,
      attempt: ctx.st().attempts + 1,
      model: worker.model,
      effort: worker.effort ?? null,
      rung: worker.rung,
      effort_level: worker.effortLevel,
      resumed: !!state.resume,
    });
  }

  const target = launchTarget(getRun(runId)!);
  // The worker's text_delta events (--include-partial-messages) arrive one
  // token at a time; gather each turn's for 100ms into one transient event
  // instead of putting every token on the bus and skipping the run file
  // entirely (docs/task-chat-plan.md step 1). One coalescer per attempt: a
  // retry or a reattach starts its own turns, sharing none of the previous
  // attempt's buffers.
  const deltaCoalescer = new DeltaCoalescer({
    onFlush: delta =>
      emitRunEvent(
        run,
        { stage: stage.id, type: 'text_delta', turn: delta.turn, text: delta.text },
        { transient: true },
      ),
  });
  const handle = runClaude({
    cwd: target.cwd,
    outFile,
    prompt: attachInfo ? undefined : state.prompt,
    resume: attachInfo ? null : state.resume,
    attach: attachInfo ? { pid: attachInfo.pid, offset: attachInfo.offset } : undefined,
    model: worker.model,
    effort: worker.effort,
    permissionMode: stage.permissionMode,
    allowedTools: stage.allowedTools,
    mcp: mcpService.forRun(run.project_id)?.mcp,
    settingsFile: target.settingsFile,
    addDirs: target.addDirs,
    maxTurns: stage.maxTurns,
    timeoutMs,
    // A stage still producing output at its budget gets up to one more budget
    // rather than a kill that a resumed attempt then undoes (runs 194/213/215).
    timeoutCapMs: timeoutMs + stage.timeoutMin * 60 * 1000,
    interactive: true,
    // Only the stage worker sets this: it has the coalescer above to gather
    // the resulting text_delta events, unlike chat.ts's and planMode.ts's
    // interactive sessions, which forward every onEvent straight to a
    // per-session JSONL/bus (claude.ts's ClaudeOptions.partialMessages).
    partialMessages: true,
    env: Object.keys(ctx.stageEnv).length ? ctx.stageEnv : undefined,
    onEvent: e => {
      noteMessageDelivery(run, 'implementer', e);
      if (e.type === 'text_delta') {
        if (typeof e.turn === 'string') deltaCoalescer.delta(e.turn, typeof e.text === 'string' ? e.text : '');
        return;
      }
      // The settled event for a turn (its complete `text`) flushes that
      // turn's buffer first, so the merged delta reaches the bus before the
      // event that supersedes it.
      if (typeof e.turn === 'string') deltaCoalescer.settle(e.turn);
      emitRunEvent(run, { stage: stage.id, ...scrubLogin(e) });
    },
    onOffset: offset => ctx.patchStage({ out_offset: offset }, true),
  });
  // A reattached handle has no stdin (it belongs to a process spawned before
  // this server started), so it is never steerable; only a freshly spawned
  // attempt is registered.
  if (!attachInfo) liveSession.register('run', runId, 'implementer', handle);
  if (!attachInfo && handle.pid != null) ctx.patchStage({ pid: handle.pid }, true);
  state.attachInfo = null;
  const entry = activeRuns.get(runId);
  if (entry) entry.cancel = handle.cancel;
  const res = await handle.promise;
  // Nothing more will settle a turn still buffered once the handle is gone.
  deltaCoalescer.end();
  liveSession.release('run', runId, 'implementer');
  if (entry) entry.cancel = null;
  ctx.patchStage({ pid: null }, true);
  // This attempt's process is gone; any message still `pending`/`sent` against
  // it was written to a stdin nobody will ever read again. Flush it forward now
  // rather than leaving it to be misread as still-live by the next attempt's
  // handle, which reuses the same run/role key.
  expireRunMessages(getRun(runId)!);
  return { res, entry };
}

// What the stage loop does next once the check has spoken: go round again with
// the findings as the worker's brief, stop here with an outcome, or carry on to
// announcing the stage done.
type CheckStep = { next: 'retry' } | { next: 'settled'; outcome: StageOutcome } | { next: 'proceed' };

// The check on a stage that reported itself done. Mutates the attempt's round
// budget and escalation state, exactly as the inline loop did.
async function checkStageResult(
  ctx: StageCtx,
  state: AttemptState,
  entry: { canceled: boolean } | undefined,
  recordRound: (r: RoundState) => void,
): Promise<CheckStep> {
  const { runId, wf, run, stage } = ctx;
  const check = stage.check!;
  const round = state.rejections + 1;
  let verdict: CheckVerdict;
  const restartFailure =
    state.rejections > 0 && ctx.app && ctx.appSettings && ctx.app.kind === 'web'
      ? await restartProduct(ctx, ctx.appSettings)
      : null;
  if (restartFailure) {
    recordRound({
      round,
      kind: 'command',
      verdict: 'fail',
      summary: restartFailure.summary,
      started_at: restartFailure.at,
      finished_at: nowIso(),
    });
    emitRunEvent(run, {
      type: 'check_result',
      stage: stage.id,
      kind: 'command',
      round,
      verdict: 'fail',
      summary: restartFailure.summary,
    });
    verdict = {
      verdict: 'fail',
      brief: restartFailure.brief,
      human: restartFailure.summary,
      key: `restart:${restartFailure.summary}`,
      // The product failing to restart is not a judge's finding about a
      // repository - it always briefs whichever agent this stage's own
      // worker is.
      findings: [],
      decision: null,
    };
  } else {
    verdict = await runCheck(runId, wf, stage, round, state.lastSummary, recordRound, ctx.stageEnv);
  }
  if (entry?.canceled) return { next: 'settled', outcome: settleStage(ctx, { outcome: 'canceled', fullText: '' }) };
  if (verdict.verdict === 'error') {
    // Infrastructure, not the work: a check that could not run must not
    // hold a finished stage hostage. Say so and let the stage through.
    emitRunEvent(run, {
      type: 'note',
      text: `The "${stage.title}" check could not run (${verdict.summary}); continuing without it.`,
    });
    return { next: 'proceed' };
  }
  // Two roads to the exhaustion policy: the check kept rejecting the work, or
  // the judge never managed to say anything about it. Both leave the stage
  // unverified, which is the thing the policy is there to decide.
  if (verdict.verdict === 'inconclusive') {
    return settleExhaustedCheck(ctx, state, verdict, verdict.summary, verdict.human);
  }
  if (verdict.verdict !== 'fail') return { next: 'proceed' };

  // A judge that raised a decision is not asking for another fix round: the
  // work is blocked on a choice the task never settled, and more rounds would
  // only have the worker guess at it. Ask the person now, however many rounds
  // are left and whatever the exhaustion policy says. The round is not counted
  // against the budget - the answer resumes the worker, and a human resume
  // starts the rounds over anyway.
  if (verdict.decision) return askCheckDecision(ctx, state, verdict.decision, verdict.human);

  state.rejections++;
  const stalled = state.lastCheckKey !== null && state.lastCheckKey === verdict.key;
  state.lastCheckKey = verdict.key;
  if (state.rejections < check.rounds && !stalled) {
    // A project-scope stage's judge may point at a specific repository
    // instead of something to fix in this stage's own agent, which touched
    // none of the repositories itself; when it does, and that repository has
    // a live child run under this task, sending its block back to redo its
    // part is the useful thing to do with the finding, not re-briefing this
    // stage (docs/product-tasks-plan.md, Phase 4b). This round still spends
    // the same budget an ordinary rejection would have - retarget_carry is
    // what lets the next fresh attempt at this stage pick the count back up
    // instead of starting the budget over.
    const groups = run.scope === 'project' ? matchRetargetGroups(run.project_id, run.task_id, verdict.findings) : [];
    if (groups.length) {
      emitRunEvent(run, {
        type: 'note',
        text: `Check round ${round} of ${check.rounds} did not pass; sending ${groups.map(g => g.repoName).join(', ')} back to redo its part instead of the worker.`,
      });
      ctx.patchStage(
        {
          retarget_carry: {
            rejections: state.rejections,
            lastCheckKey: state.lastCheckKey,
            escalated: state.escalated,
          },
        },
        true,
      );
      return {
        next: 'settled',
        outcome: settleStage(ctx, {
          outcome: 'retarget',
          fullText: '',
          retarget: { groups, round, rounds: check.rounds },
        }),
      };
    }
    emitRunEvent(run, {
      type: 'note',
      text: `Check round ${round} of ${check.rounds} did not pass; sending the findings back to the worker.`,
    });
    state.resume = ctx.st().session_id;
    let brief = verdict.brief;
    if (check.escalate && !state.escalated) {
      state.escalated = true;
      const w = workerFor(stage, state.escalated, run);
      // Against what the stage was already running as, which is the rung's model
      // when a rung resolved it rather than the stage's own `model` field.
      const before = workerFor(stage, false, run);
      const how = [w.model !== before.model ? `on ${w.model}` : '', w.effort ? `at ${w.effort} effort` : '']
        .filter(Boolean)
        .join(', ');
      emitRunEvent(run, {
        type: 'check_escalated',
        stage: stage.id,
        round: round + 1,
        model: w.model,
        effort: w.effort ?? null,
      });
      ctx.patchStage({ model: w.model });
      brief = `This round you are running ${how}, because the previous round did not pass. Take the findings below as the whole of what is wrong; fix root causes, not symptoms.\n\n${verdict.brief}`;
    }
    state.prompt = state.resume
      ? brief
      : buildStagePrompt(getRun(runId)!, wf, stage, getStages(getRun(runId)!)) + `\n\n${brief}`;
    return { next: 'retry' };
  }
  const why = stalled
    ? `the same findings came back twice, so another round would not converge`
    : `its ${check.rounds} round${check.rounds === 1 ? '' : 's'} are used up`;
  const outstanding = `The "${stage.title}" stage did not pass its check after ${state.rejections} round${state.rejections === 1 ? '' : 's'} (${why}).\n${verdict.human}`;
  return settleExhaustedCheck(ctx, state, verdict, why, outstanding);
}

// The judge found the work blocked on a choice only a person can make. Park the
// stage on a check question whose text is the decision itself, with the full
// verdict behind it, and let answers.ts's check handler resume the worker with
// the answer, accept the work as-is, or stop the run - the same three roads an
// exhausted check offers, reached without burning the rounds first.
function askCheckDecision(ctx: StageCtx, state: AttemptState, decision: string, verdictText: string): CheckStep {
  const { runId, run, stage, stageIndex } = ctx;
  emitRunEvent(run, {
    type: 'note',
    text: `The "${stage.title}" judge raised a decision only a person can make; asking before spending another round.`,
  });
  ctx.patchStage({ status: 'waiting', summary: state.lastSummary });
  createQuestion(
    getRun(runId)!,
    stage,
    stageIndex,
    'check',
    truncate(decision, 1_800),
    ['Decide (add a note)', 'Accept as-is and continue', 'Stop the run'],
    'Decision needed',
    `${decision}\n\nThe judge's full verdict:\n${verdictText}`,
  );
  return { next: 'settled', outcome: settleStage(ctx, { outcome: 'waiting', fullText: '' }) };
}

// The check is not going to pass: its rounds are gone (used up, or the same
// findings twice), or its judge never managed a verdict at all. Either way the
// stage's onExhausted policy decides between carrying on with the failure noted,
// asking the human, and failing the stage.
function settleExhaustedCheck(
  ctx: StageCtx,
  state: AttemptState,
  verdict: { human: string },
  why: string,
  outstanding: string,
): CheckStep {
  const { runId, run, stage, stageIndex } = ctx;
  const check = stage.check!;
  emitRunEvent(run, {
    type: 'check_exhausted',
    stage: stage.id,
    rounds: state.rejections,
    policy: check.onExhausted,
    reason: why,
  });
  if (check.onExhausted === 'continue') {
    emitRunEvent(run, { type: 'note', text: `${outstanding}\nThe workflow says to continue anyway.` });
    state.lastSummary = `${state.lastSummary}\n\nCheck not passed (continued by policy): ${truncate(verdict.human, 600)}`;
    return { next: 'proceed' };
  }
  if (check.onExhausted === 'human') {
    ctx.patchStage({ status: 'waiting', summary: state.lastSummary });
    // The question text is what fits in a notification; the findings are what the
    // answer turns on. A judge that reports four defects overruns 1,800 characters
    // around the second, and "Accept as-is and continue" was being chosen over
    // findings the reader could not see. Carry the whole verdict as full_text -
    // the same field a plan gate already uses for the document it is deciding on.
    createQuestion(
      getRun(runId)!,
      stage,
      stageIndex,
      'check',
      truncate(outstanding, 1_800),
      ['Accept as-is and continue', 'Give guidance (add a note)', 'Stop the run'],
      'Check not passed',
      outstanding,
    );
    return { next: 'settled', outcome: settleStage(ctx, { outcome: 'waiting', fullText: '' }) };
  }
  ctx.patchStage({
    status: 'failed',
    summary: state.lastSummary,
    attempts: ctx.st().attempts + 1,
    finished_at: nowIso(),
  });
  emitRunEvent(run, {
    type: 'stage_failed',
    stage: stage.id,
    attempt: ctx.st().attempts,
    error: truncate(outstanding, 500),
  });
  learning.recordIncident(run, stage.id, 'stage_failed', ctx.st().attempts, outstanding);
  createQuestion(
    getRun(runId)!,
    stage,
    stageIndex,
    'failure',
    truncate(outstanding, 1_800),
    ['Retry stage', 'Abort run'],
    'Stage failure',
    outstanding,
  );
  return { next: 'settled', outcome: settleStage(ctx, { outcome: 'waiting', fullText: '' }) };
}

// The repository names a project-scope stage's FRIDAY_STAGE_RESULT carried as
// "repos", resolved to ids in this project - unknown names dropped. Undefined
// when the marker carried no "repos" array at all, which is different from an
// empty array (the field was there, every name in it was just unrecognized).
function reposFromMarker(projectId: number, raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const byName = new Map(
    many<Pick<RepoRow, 'id' | 'name'>>('SELECT id, name FROM repos WHERE project_id = ?', projectId).map(r => [
      r.name.toLowerCase(),
      r.id,
    ]),
  );
  const ids: number[] = [];
  for (const name of raw) {
    const id = byName.get(str(name).trim().toLowerCase());
    if (id != null) ids.push(id);
  }
  return ids;
}

// What only a project-scope stage's "done" carries: the repositories its
// result named, and the doc its report file was imported into. A repo-scope
// stage has neither a workspace nor anywhere to have written a report, so this
// is a no-op for one (docs/product-tasks-plan.md, Phase 2c).
function projectStageExtras(
  ctx: StageCtx,
  marker: Record<string, unknown>,
): { repos?: number[]; subtasks?: SubtaskProposal[] } {
  const { run, stage } = ctx;
  if (run.scope !== 'project' || !run.workspace) return {};
  const reportPath = path.join(run.workspace, '.friday', 'out', `${stage.id}.md`);
  let content = '';
  try {
    content = fs.readFileSync(reportPath, 'utf8');
  } catch {
    /* no report file was written for this stage - nothing to import */
  }
  if (content.trim()) {
    const task = one<Pick<TaskRow, 'title'>>('SELECT title FROM tasks WHERE id = ?', run.task_id);
    const title = `${stage.title}: ${task?.title ?? `task #${run.task_id}`}`.slice(0, docs.MAX_TITLE).trim();
    const doc = docs.createNote(run.project_id, { title, content, userId: null });
    ctx.patchStage({ report_doc_id: doc.id }, true);
    emitRunEvent(run, {
      type: 'note',
      text: `"${stage.title}"'s report was saved as a document on the ticket: "${doc.title}".`,
    });
  } else {
    ctx.patchStage({ report_doc_id: null }, true);
  }
  // docs/product-tasks-plan.md, Phase 5c: subtasks win over repos when a
  // stage's result names both - a task cannot become an umbrella (subtasks
  // of its own) and a fan-out target (a repository run each) from the very
  // same decision. The proposal is recorded on this stage's own state, not
  // acted on here: a human gate on this stage (if any) may still send it back
  // for changes before it stands, and only lifecycle.ts's execute() knows
  // once that gate (if any) is actually behind it.
  const subtasks = subtasksFromMarker(marker.subtasks);
  if (subtasks?.length) {
    if (Array.isArray(marker.repos)) {
      emitRunEvent(run, {
        type: 'note',
        text: `"${stage.title}" named both repositories and subtasks; filing ${subtasks.length} subtask${subtasks.length === 1 ? '' : 's'} and ignoring the repositories it named.`,
      });
    }
    ctx.patchStage({ subtasks }, true);
    return { subtasks };
  }
  const repos = reposFromMarker(run.project_id, marker.repos);
  return repos !== undefined ? { repos } : {};
}

// The stage reported done and its check (if any) is satisfied.
function finishStage(
  ctx: StageCtx,
  state: AttemptState,
  text: string,
  marker: Record<string, unknown>,
  resumed: boolean,
): StageOutcome {
  const { runId, run, stage } = ctx;
  // A sign-in the stage found or was told (prompts.ts, appVerifyBlock) joins
  // the project's saved recipe so the next run starts with it. It is then
  // dropped from the result: the password lives in the recipe and nowhere else.
  const login = loginFromMarker(marker.login);
  if (login) verificationDiscovery.saveLogin(run.project_id, login);
  delete marker.login;
  ctx.patchStage({
    status: 'done',
    summary: state.lastSummary,
    finished_at: nowIso(),
    // Task #140. Written on every finished stage rather than only when the
    // result carried one, so a rerun that recommends nothing clears the
    // recommendation the previous attempt left on the ticket.
    proposed_task: proposedFollowUpFromMarker(marker.proposed_task),
  });
  // docs/autopilot-plan.md, Chunk E: work this stage found and drafted as tasks
  // instead of doing, and the one record of its recommended follow-up.
  intakeStageProposals(run, stage, marker.proposals);
  recordFollowUp(run, stage.id, proposedFollowUpFromMarker(marker.proposed_task));
  // Collected before the stage is announced done, so the ticket never shows a
  // finished stage whose evidence is still arriving.
  // A video stage's rendered cut is offered even when its marker forgot it (videoWorkspace.ts).
  const evidence = withCutEvidence(run, ctx.wf, marker.evidence, ctx.st().started_at);
  collectEvidence(getRun(runId)!, stage, evidence, stage.check ? state.rejections + 1 : null);
  // Closes the loop on the lessons this stage's prompt carried: which ones the
  // agent actually says it followed. Optional and never a reason to fail a stage.
  learning.recordApplied(runId, marker.applied);
  emitRunEvent(run, { type: 'stage_done', stage: stage.id, summary: truncate(state.lastSummary, 500) });
  // Succeeding after a failed attempt (or a human bounce) is the loop's best
  // signal: the failure now has a known fix.
  if (ctx.st().attempts > 0 || resumed)
    learning.pairResolution(run, stage.id, `Succeeded on attempt ${ctx.st().attempts + 1}: ${state.lastSummary}`);
  const questions = stage.id === 'plan' ? planQuestions.parseQuestions(text) : [];
  const { repos, subtasks } = projectStageExtras(ctx, marker);
  return settleStage(ctx, { outcome: 'done', fullText: stripMarkers(text), planQuestions: questions, repos, subtasks });
}

// The attempt did not end in a usable "done". Two of the three ways out cost no
// retry: the platform pushing back, and Friday's own turn budget expiring.
async function planRetry(
  ctx: StageCtx,
  state: AttemptState,
  res: ClaudeResult,
  marker: unknown,
  entry: { canceled: boolean } | undefined,
  maxAttempts: number,
): Promise<'retry' | 'canceled' | 'exhausted'> {
  const { runId, wf, run, stage } = ctx;
  // Rate limits are the platform pushing back, not the agent failing: back off
  // and retry without spending the stage's retry budget.
  //   This is also where an upstream API error lands, and the reason there is no
  // separate arm for one (task #117). What decides the treatment is whether the
  // platform will say something different in 90 seconds, not who produced the
  // error: "overloaded", a 429 or a usage limit reads as transient and matches
  // here on the result text alone, so it already backs off for free. A 400 for a
  // CLI too old for the model does not - retrying it only lands on the same wall
  // - so it falls through to the ordinary failure question below, where a person
  // is told what the API said and can update the CLI and press Retry stage.
  if (
    /rate.?limit|429|overloaded|too many requests|usage limit|limit reached/i.test(state.lastSummary) &&
    state.backoffs < 3
  ) {
    state.backoffs++;
    const waitS = 90 * state.backoffs;
    emitRunEvent(run, {
      type: 'note',
      text: `Rate limit hit; backing off ${waitS}s (${state.backoffs}/3) without consuming a retry.`,
    });
    await new Promise(r => setTimeout(r, waitS * 1000));
    if (entry?.canceled) return 'canceled';
    state.resume = ctx.st().session_id;
    state.prompt = state.resume
      ? 'The previous attempt stopped on a rate limit. Continue the stage from where you left off. End with FRIDAY_STAGE_RESULT.'
      : buildStagePrompt(getRun(runId)!, wf, stage, getStages(getRun(runId)!));
    return 'retry';
  }

  // Hitting the CLI's own --max-turns budget mid-work is Friday's turn budget
  // expiring, not the agent failing: there is no FRIDAY_STAGE_RESULT marker
  // because the agent never got the turn in which it would write one (`marker`
  // is null here). A human clicking "Retry stage" on this exact failure
  // always just resumed the same session, which finished in a fraction of the
  // time and cost - so do that automatically, without spending the retry
  // budget, waking anyone, or logging a learning incident: there is no prompt
  // fix for "the turn limit was too low", and recording one just trains the
  // loop to escalate a false positive.
  //   terminalReason is the CLI's own machine-readable field, so it is the
  // signal to trust. The prose match behind it is only a fallback:
  // describeResultFailure() spells the reason out just when the result
  // carried no text of its own, so it cannot carry this on its own. Capped so
  // a stage genuinely stuck in a loop (not just short on turns) still reaches
  // a human after a couple of tries.
  const hitTurnBudget = res.terminalReason === 'max_turns' || /terminal reason:\s*max_turns\b/i.test(state.lastSummary);
  if (!marker && hitTurnBudget && state.maxTurnResumes < 3) {
    state.maxTurnResumes++;
    emitRunEvent(run, {
      type: 'note',
      text: `Stage "${stage.title}" hit its turn budget (${stage.maxTurns}) mid-work (${state.maxTurnResumes}/3); resuming the same session without consuming a retry.`,
    });
    state.resume = res.sessionId ?? ctx.st().session_id;
    state.prompt = state.resume
      ? 'The previous attempt stopped because it reached its turn budget, not because it failed. Continue the stage from exactly where you left off and complete it. End with FRIDAY_STAGE_RESULT.'
      : buildStagePrompt(getRun(runId)!, wf, stage, getStages(getRun(runId)!));
    return 'retry';
  }

  ctx.patchStage({ attempts: ctx.st().attempts + 1 });
  emitRunEvent(run, {
    type: 'stage_failed',
    stage: stage.id,
    attempt: ctx.st().attempts,
    error: truncate(state.lastSummary, 500),
  });
  learning.recordIncident(run, stage.id, 'stage_failed', ctx.st().attempts, state.lastSummary);
  if (ctx.st().attempts >= maxAttempts) return 'exhausted';
  state.resume = ctx.st().session_id;
  state.prompt = state.resume
    ? `Your previous attempt at this stage did not succeed: ${truncate(state.lastSummary, 800)}\nDiagnose the root cause, fix it, and complete the stage. End with FRIDAY_STAGE_RESULT.`
    : buildStagePrompt(getRun(runId)!, wf, stage, getStages(getRun(runId)!)) +
      `\n\nNote: a previous attempt failed with: ${truncate(state.lastSummary, 500)}`;
  return 'retry';
}

// Warm hand-off between stages (docs/workflow-speed-plan.md, Phase 3): a
// stage marked `continueSession` skips its cold start, on its very first
// attempt only, and resumes the immediately preceding stage's session
// instead - the worker already knows the files it touched and the reasoning
// it did, rather than rediscovering it from scratch. Eligible only when the
// previous stage finished `done` with a session to resume and ran the same
// model: a resumed session's later turns run through whichever model this
// call passes, not the one recorded when the session was created, so a
// different model is treated the same as no usable session at all - it
// falls back to a cold start, noisily, so a workflow author can see why. Any
// other reason there is nothing to resume (first stage, previous stage not
// done, no session id) falls back silently, the same as `continueSession`
// never having been set. The resumed session still needs this stage's own
// full brief - resuming only carries the conversation forward, not what to
// do next - so the caller must use the returned prompt in place of a cold
// buildStagePrompt() call.
function continueFromPreviousStage(ctx: StageCtx, run: RunRow): { sessionId: string; prompt: string } | null {
  const { wf, stage, stageIndex } = ctx;
  if (!stage.continueSession || stageIndex === 0) return null;
  const prevDef = wf.stages[stageIndex - 1];
  const prevState = getStages(run)[stageIndex - 1];
  if (!prevDef || !prevState || prevState.status !== 'done' || !prevState.session_id) return null;
  // Both sides through the ladder: two stages on the same rung are on the same
  // model, and a rung and a model that happen to agree are too.
  // The task's effort level shifts both sides equally, so it never decides this
  // on its own - but a shift can still move one stage's rung and not the other's.
  const shift = shiftForTask(run.task_id);
  const prevModel = resolveStage(prevDef, run.project_id, shift).model;
  const thisModel = resolveStage(stage, run.project_id, shift).model;
  if (prevModel !== thisModel) {
    emitRunEvent(run, {
      type: 'note',
      text: `Not continuing the "${prevDef.title}" session for "${stage.title}": it ran on ${prevModel}, this stage runs on ${thisModel}.`,
    });
    return null;
  }
  emitRunEvent(run, { type: 'note', text: `Continuing the ${prevDef.title} session for "${stage.title}".` });
  return { sessionId: prevState.session_id, prompt: buildStagePrompt(run, wf, stage, getStages(run)) };
}

// A cold start (or a warm hand-off) that also has words held for this stage
// carries them at the end of the brief, as what the person said rather than as
// part of the instructions - see ResumeCtx.held.
function withHeldWords(prompt: string, resumeCtx: ResumeCtx | null): string {
  return resumeCtx?.held ? `${prompt}\n\n${resumeCtx.text}` : prompt;
}

export async function runStage(
  runId: number,
  wf: WorkflowDef,
  stageIndex: number,
  resumeCtx: ResumeCtx | null,
  attach: AttachInfo | null = null,
): Promise<StageOutcome> {
  const run = getRun(runId)!;
  const ctx = makeCtx(runId, wf, stageIndex, run);
  const { stage } = ctx;

  // started_at is set once, the first time this stage goes running, and kept
  // across every later attempt or human resume - only resetStagesFrom clears it.
  ctx.patchStage({ status: 'running', ...(ctx.st().started_at ? {} : { started_at: nowIso() }) });
  update('runs', runId, { status: 'running' });
  update('tasks', run.task_id, { status: 'running', updated_at: nowIso() });
  emitState({ project_id: run.project_id, task_id: run.task_id });

  const resume = resumeCtx && ctx.st().session_id ? ctx.st().session_id : null;
  // A project-scope stage's check round that sent a repository back around
  // (retarget.ts) leaves what it had spent of its own round budget here,
  // since this call - a fresh attempt once every named repository settles -
  // is a wholly new invocation with no memory of its own otherwise. Read
  // once and cleared immediately: a human resume (this function called
  // again from a "Give guidance" answer) carries none of this and starts the
  // budget over, by design.
  const carry = ctx.st().retarget_carry;
  if (carry) ctx.patchStage({ retarget_carry: undefined }, true);
  // Only the stage's very first attempt is eligible: resumeCtx is null (no
  // human resume in play) and this stage has never itself produced a session
  // yet - a retry or a human resume of this exact stage always follows the
  // ordinary rules above instead.
  const handoff = !resume && !ctx.st().session_id ? continueFromPreviousStage(ctx, run) : null;
  const state: AttemptState = {
    resume: handoff ? handoff.sessionId : resume,
    prompt: resume
      ? resumeCtx!.text
      : withHeldWords(handoff ? handoff.prompt : buildStagePrompt(run, wf, stage, getStages(run)), resumeCtx),
    lastSummary: '',
    attachInfo: attach,
    backoffs: 0,
    maxTurnResumes: 0,
    // Check rounds are the other budget, and just as local: a human resume
    // (this function called again) starts them over - unless `carry` above
    // says this attempt is a retarget round's continuation instead.
    rejections: carry?.rejections ?? 0,
    lastCheckKey: carry?.lastCheckKey ?? null,
    escalated: carry?.escalated ?? false,
  };

  // check.baseline (docs/workflow-simplification-plan.md, Phase 3): taken once,
  // on the worktree exactly as this stage found it, before its worker's first
  // attempt - so the guard is "never taken yet" rather than "this is attempt
  // zero": a restart before the worker started would otherwise take it twice,
  // the second time against work already begun.
  if (stage.check?.baseline && stage.check.command && ctx.st().baseline_output === undefined) {
    await takeBaseline(run, stageIndex, stage, ctx.stageEnv);
  }

  if (stage.app) {
    const settled = await startStageApp(ctx);
    if (settled) return settled;
  }

  // attempts counts FAILED attempts only; human resumes never consume the retry budget.
  const maxAttempts = stage.retry + 1;
  const recordRound = (r: RoundState) => ctx.patchStage({ rounds: [...(ctx.st().rounds ?? []), r] });

  while (true) {
    const { res, entry } = await spawnAttempt(ctx, state);

    // abortRun() may have already deleted this run's activeRuns entry by the time
    // the process exit is detected here; re-fetching from the map would miss the
    // cancellation, so check the captured entry object (mutated in place) instead.
    if (entry?.canceled) {
      // A stop (stageControl.ts) travels the same way a cancel does - the entry
      // is flagged and the process killed - but leaves the stage 'stopped'
      // rather than ending the run, and its session is what a later resume or
      // revise continues. The dying process reports that session here, and it
      // is recorded whatever the stage now reads: a resume waiting for this loop
      // to let go may already have claimed the stage back as 'running', and it
      // is about to read exactly this.
      if (res.sessionId) ctx.patchStage({ session_id: res.sessionId });
      const stopped = ctx.st().status === 'stopped';
      emitRunEvent(run, {
        type: 'note',
        // Stage-tagged so it lands in this stage's own chat, where whoever
        // pressed Stop is looking (docs/task-chat-plan.md).
        stage: stage.id,
        text: stopped
          ? `Stage "${stage.title}" was stopped; its process is gone and the run is waiting.`
          : `Stage "${stage.title}" exited after the run was canceled; ignoring its result.`,
      });
      return settleStage(ctx, { outcome: 'canceled', fullText: '' });
    }

    if (res.sessionId) ctx.patchStage({ session_id: res.sessionId });
    if (res.costUsd) update('runs', runId, { cost_usd: (getRun(runId)!.cost_usd ?? 0) + res.costUsd });
    chargeTurns(runId, res.turns);

    const text = res.resultText ?? '';
    const q = asRecord(parseMarker(text, 'FRIDAY_QUESTION'));
    if (q.question) {
      ctx.patchStage({ status: 'waiting' });
      createQuestion(
        getRun(runId)!,
        stage,
        stageIndex,
        'agent',
        str(q.question),
        Array.isArray(q.options) ? q.options.map(str).slice(0, 6) : [],
        q.context ? str(q.context) : '',
      );
      return settleStage(ctx, { outcome: 'waiting', fullText: '' });
    }

    const rawResult = parseMarker(text, 'FRIDAY_STAGE_RESULT');
    const r = asRecord(rawResult);
    const status = r.status === 'done' || r.status === 'failed' ? r.status : res.ok ? 'done' : 'failed';
    state.lastSummary = r.summary
      ? str(r.summary)
      : res.ok
        ? truncate(stripMarkers(text), 600)
        : (res.error ?? 'unknown failure');

    if (status === 'done' && stage.check) {
      const step = await checkStageResult(ctx, state, entry, recordRound);
      if (step.next === 'settled') return step.outcome;
      if (step.next === 'retry') continue;
    }

    if (status === 'done') return finishStage(ctx, state, text, r, !!resumeCtx);

    const next = await planRetry(ctx, state, res, rawResult, entry, maxAttempts);
    if (next === 'canceled') return settleStage(ctx, { outcome: 'canceled', fullText: '' });
    if (next === 'exhausted') break;
  }

  ctx.patchStage({ status: 'failed', summary: state.lastSummary, finished_at: nowIso() });
  createQuestion(
    getRun(runId)!,
    stage,
    stageIndex,
    'failure',
    `Stage "${stage.title}" failed after ${maxAttempts} attempt(s): ${truncate(state.lastSummary, 600)}`,
    ['Retry stage', 'Abort run'],
    'Stage failure',
    `Stage "${stage.title}" failed after ${maxAttempts} attempt(s):\n${state.lastSummary}`,
  );
  return settleStage(ctx, { outcome: 'waiting', fullText: '' });
}
