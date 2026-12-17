import { one, parseJson } from '../../db.js';
import type { ProjectRow } from '../../db/rows.js';
import * as appUnderTest from '../appUnderTest.js';
import * as appSlot from './appSlot.js';
import * as toolShims from '../toolShims.js';
import * as liveFrames from '../liveFrames.js';
import { normalizeVerification, type VerificationSettings } from '../verification.js';
import * as verificationDiscovery from '../verificationDiscovery.js';
import type { WorkflowDef, StageDef } from '../../workflow-schema.js';
import { nowIso, truncate, errorMessage } from '../../util.js';
import { getRun, runNumber, type RunRow, type StageState } from './state.js';
import { emitRunEvent } from './events.js';
import { activeRuns } from './live.js';
import { collectEvidence } from './evidence.js';
import { createQuestion } from './questions.js';
import { expireRunMessages } from './messages.js';
import type { StageOutcome } from './stage.js';

// The product under test for one stage: working out how to start it
// (verificationDiscovery.ts), waiting for the project's app slot, starting it,
// restarting it between check rounds, and giving everything back when the stage
// settles. Split out of stage.ts, which only calls startStageApp and
// settleStage.

// The stage's own live state: the product it started, the environment that
// carries it into the agent and the check, and the two accessors on the stage's
// persisted row.
export interface StageCtx {
  runId: number;
  wf: WorkflowDef;
  stageIndex: number;
  stage: StageDef;
  // The row as it was when the stage started. Only ever read for its ids (the
  // run transcript), never for state that moves during the stage.
  run: RunRow;
  app: appUnderTest.RunningApp | null;
  appSettings: VerificationSettings | null;
  // Held from the moment this stage's `app: true` slot (appSlot.ts) is
  // granted until settleStage() releases it - never gated on `app` itself,
  // since a start that throws before `app` is ever assigned still held the
  // slot and still has to give it back. Call it at most once; settleStage's
  // releaseAppSlot() is what makes that safe to not have to think about at
  // each call site.
  appSlotRelease: (() => void) | null;
  stageEnv: Record<string, string>;
  st: () => StageState;
  patchStage: (patch: Partial<StageState>, quiet?: boolean) => void;
}

// The failure question startStageApp parks on when Friday cannot get the
// product started, and the option whose free text answers.ts hands back to
// discovery as a hint.
export const RETRY_OPTION = 'Retry stage';
export const TELL_FRIDAY_OPTION = 'Tell Friday what changed';
export const ABORT_OPTION = 'Abort run';

// Give back this stage's app slot (appSlot.ts, docs/workflow-speed-plan.md,
// Phase 5), if it is holding one. Idempotent: settleStage can be reached more
// than once down different branches of the same call in principle, and a
// released slot must never be released again.
export function releaseAppSlot(ctx: StageCtx): void {
  if (!ctx.appSlotRelease) return;
  const release = ctx.appSlotRelease;
  ctx.appSlotRelease = null;
  release();
}

// Whichever way the stage ends: stop the product, and make sure anything sent to
// it that never got confirmed as delivered does not vanish - it becomes an
// intervention the next stage reads, same as run_interventions already
// guarantees.
export function settleStage(ctx: StageCtx, outcome: StageOutcome): StageOutcome {
  if (ctx.app) {
    const a = ctx.app;
    ctx.app = null;
    // The slot is what stands between this project's next run and a second
    // product on the same machine, so it must not be given back until the
    // process this stage started is actually gone - releasing it as soon as
    // stop() is merely requested would let a queued run start booting before
    // this one's port and process tree are free.
    a.stop()
      .catch(() => {})
      .finally(() => releaseAppSlot(ctx));
    liveFrames.clear(ctx.runId);
  } else {
    releaseAppSlot(ctx);
  }
  expireRunMessages(getRun(ctx.runId)!);
  return outcome;
}

// A later check round must see the product built from the worker's fix, not the
// one started before it: stop it and start it again, on the same address when it
// is still free. A product that no longer starts is that round's finding, handed
// to the worker like any other rejection.
export async function restartProduct(
  ctx: StageCtx,
  settings: VerificationSettings,
): Promise<{ at: string; summary: string; brief: string } | null> {
  const { runId, run, stage } = ctx;
  const at = nowIso();
  const previous = ctx.app!;
  ctx.app = null;
  emitRunEvent(run, { type: 'note', text: `Restarting the product with the worker's changes before the check.` });
  await previous.stop().catch(() => {});
  try {
    ctx.app = await appUnderTest.start(settings, {
      worktree: run.worktree,
      label: `run-${runId}-${stage.id}`,
      port: previous.port,
      onNote: text => emitRunEvent(run, { type: 'note', text }),
      baseBranch: run.base_branch ?? undefined,
    });
  } catch (err) {
    const output = err instanceof appUnderTest.AppStartError ? err.output : '';
    if (output.trim()) collectEvidence(getRun(runId)!, stage, [{ title: 'Product restart output', text: output }]);
    const message = errorMessage(err);
    const summary = `the product could not be started from the worker's changes: ${truncate(message, 300)}`;
    return {
      at,
      summary,
      brief: `The product could not be started from your changes, so the check could not run.\n${truncate(message, 400)}\n\nOutput:\n${truncate(output.trim(), 3000)}\n\nFix that first; the findings from the previous round still stand.`,
    };
  }
  ctx.stageEnv = { ...ctx.stageEnv, ...ctx.app.env };
  if (ctx.app.url !== previous.url)
    emitRunEvent(run, {
      type: 'note',
      text: `The product is back up at ${ctx.app.url}; the check gets the new address.`,
    });
  return null;
}

// Two runs of the same project must never boot the product at the same time
// on this machine (appSlot.ts, docs/workflow-speed-plan.md, Phase 5): wait for
// this project's slot before startStageApp ever calls appUnderTest.start.
// Done before spawnAttempt sets attempt_started_at, so the wait never eats
// into the stage's own timeoutMin - only the time actually spent running the
// worker does. Cancellation reaches a waiting stage the same way it reaches a
// running worker: abortRun() calls activeRuns.get(runId).cancel(), which here
// aborts the wait instead of a Claude process. A non-null return is the
// stage's whole outcome (always 'canceled' here); null means the slot is
// granted and the caller should carry on starting the app.
export async function waitForAppSlot(ctx: StageCtx): Promise<StageOutcome | null> {
  const { runId, run, stage } = ctx;
  const holder: appSlot.AppSlotHolder = { runId, runNumber: runNumber(run), stageTitle: stage.title };
  const waitingBehind = appSlot.currentHolder(run.project_id);
  if (waitingBehind) {
    emitRunEvent(run, {
      type: 'note',
      text: `Waiting for run #${waitingBehind.runNumber}'s "${waitingBehind.stageTitle}" to release the product before starting this one.`,
    });
  }
  const entry = activeRuns.get(runId);
  const controller = new AbortController();
  if (entry) entry.cancel = () => controller.abort();
  try {
    ctx.appSlotRelease = await appSlot.acquireAppSlot(run.project_id, holder, controller.signal);
  } catch (err) {
    if (err instanceof appSlot.AppSlotAbortedError) return settleStage(ctx, { outcome: 'canceled', fullText: '' });
    throw err;
  } finally {
    if (entry) entry.cancel = null;
  }
  if (entry?.canceled) {
    releaseAppSlot(ctx);
    return settleStage(ctx, { outcome: 'canceled', fullText: '' });
  }
  if (waitingBehind) emitRunEvent(run, { type: 'note', text: `The product is free; starting "${stage.title}".` });
  return null;
}

// A project whose saved recipe is "nothing to start" holds no slot: there is
// no product for two runs to fight over, so it does not queue behind one.
function savedKind(projectId: number): VerificationSettings['kind'] | null {
  const row = one<Pick<ProjectRow, 'verification'>>('SELECT verification FROM projects WHERE id = ?', projectId);
  try {
    return normalizeVerification(parseJson<unknown>(row?.verification ?? null, null))?.kind ?? null;
  } catch {
    return null;
  }
}

type Resolved =
  | { status: 'ready'; settings: VerificationSettings; app: appUnderTest.RunningApp }
  | { status: 'stuck'; reason: string; output: string }
  | { status: 'canceled' };

// Starts a recipe Friday already has (the saved one, or a discovered "other"
// that started nothing), attaching what a failed start printed as evidence.
async function startRecipe(
  ctx: StageCtx,
  settings: VerificationSettings,
): Promise<{ app: appUnderTest.RunningApp } | { message: string; output: string }> {
  const { runId, run, stage } = ctx;
  emitRunEvent(run, {
    type: 'note',
    text:
      settings.kind === 'android'
        ? `Starting the app on the emulator ${settings.avd} for "${stage.title}"`
        : settings.kind === 'other'
          ? `"${stage.title}" has no product to start for this project; it will exercise the change its own way.`
          : `Starting the product from the worktree for "${stage.title}": ${settings.start}`,
  });
  try {
    const app = await appUnderTest.start(settings, {
      worktree: run.worktree,
      label: `run-${runId}-${stage.id}`,
      onNote: text => emitRunEvent(run, { type: 'note', text }),
      baseBranch: run.base_branch ?? undefined,
    });
    return { app };
  } catch (err) {
    const output = err instanceof appUnderTest.AppStartError ? err.output : '';
    if (output.trim()) collectEvidence(getRun(runId)!, stage, [{ title: 'Product start output', text: output }]);
    return { message: errorMessage(err), output };
  }
}

// The recipe for this stage's product, started: the saved one, else what
// discovery works out. A saved recipe that no longer starts is discovered again
// once, with what it printed. Runs with the project's app slot already held.
async function resolveApp(ctx: StageCtx, signal: AbortSignal, hint: string | undefined): Promise<Resolved> {
  const { runId, run, stage } = ctx;
  const note = (text: string) => emitRunEvent(run, { type: 'note', text });
  const opts = (failure?: string): verificationDiscovery.DiscoveryOpts => ({
    slot: 'held',
    label: `run-${runId}-${stage.id}`,
    baseBranch: run.base_branch ?? undefined,
    hint,
    failure,
    signal,
    onNote: note,
    onEvidence: (title, text) => collectEvidence(getRun(runId)!, stage, [{ title, text }]),
  });

  let result = await verificationDiscovery.ensureRecipe(run.project_id, run.worktree, opts());
  if (result.status === 'ready' && result.source === 'saved') {
    const started = await startRecipe(ctx, result.settings);
    if ('app' in started) return { status: 'ready', settings: result.settings, app: started.app };
    note(
      `The saved way of starting this product no longer works (${truncate(started.message, 200)}); working it out again.`,
    );
    result = await verificationDiscovery.rediscover(
      run.project_id,
      run.worktree,
      opts(started.output || started.message),
    );
  }
  if (result.status !== 'ready') return result;
  if (result.app) return { status: 'ready', settings: result.settings, app: result.app };
  // Discovered "other", or a discovery this stage only joined: nothing of ours
  // is running yet.
  const started = await startRecipe(ctx, result.settings);
  if ('app' in started) return { status: 'ready', settings: result.settings, app: started.app };
  return { status: 'stuck', reason: started.message, output: started.output };
}

// Friday could not get the product started: park the stage on a failure
// question. "Tell Friday what changed" is answered in free text
// (answers.ts), which clears the saved recipe and becomes discovery's hint.
function parkStuck(ctx: StageCtx, reason: string, output: string): StageOutcome {
  const { runId, run, stage, stageIndex } = ctx;
  const why = `The product could not be started for "${stage.title}": ${truncate(reason, 400)}`;
  ctx.patchStage({ status: 'failed', summary: why, finished_at: nowIso() });
  emitRunEvent(run, { type: 'stage_failed', stage: stage.id, attempt: ctx.st().attempts, error: why });
  createQuestion(
    getRun(runId)!,
    stage,
    stageIndex,
    'failure',
    `${why}\n${truncate(output.trim(), 1_200)}`,
    [RETRY_OPTION, TELL_FRIDAY_OPTION, ABORT_OPTION],
    'Stage failure',
    `${why}\n${output.trim()}`,
  );
  return settleStage(ctx, { outcome: 'waiting', fullText: '' });
}

// The product under test, when this stage needs it. Started before the first
// attempt and stopped by settleStage() however the stage ends. A non-null return
// is the stage's whole outcome: failed to start, or canceled meanwhile.
export async function startStageApp(ctx: StageCtx): Promise<StageOutcome | null> {
  const { runId, run } = ctx;
  // The slot exists so two runs never drive one project's product at once; a
  // recipe that starts nothing holds nothing, so it does not queue behind one.
  if (savedKind(run.project_id) !== 'other') {
    const settledWhileWaiting = await waitForAppSlot(ctx);
    if (settledWhileWaiting) return settledWhileWaiting;
  }

  const hint = ctx.st().discovery_hint;
  // Cancellation reaches discovery the way it reaches a running worker: the
  // run's cancel entry aborts it.
  const entry = activeRuns.get(runId);
  const controller = new AbortController();
  if (entry) entry.cancel = () => controller.abort();
  let resolved: Resolved;
  try {
    resolved = await resolveApp(ctx, controller.signal, hint);
  } catch (err) {
    resolved = { status: 'stuck', reason: errorMessage(err), output: '' };
  } finally {
    if (entry) entry.cancel = null;
  }

  if (resolved.status === 'canceled' || entry?.canceled) {
    if (resolved.status === 'ready') ctx.app = resolved.app;
    return settleStage(ctx, { outcome: 'canceled', fullText: '' });
  }
  if (resolved.status === 'stuck') return parkStuck(ctx, resolved.reason, resolved.output);

  const { settings, app } = resolved;
  ctx.app = app;
  ctx.appSettings = settings;
  if (hint) ctx.patchStage({ discovery_hint: undefined }, true);
  if (settings.kind === 'other') releaseAppSlot(ctx);
  emitRunEvent(run, {
    type: 'note',
    text:
      app.kind === 'android'
        ? `The app is installed on ${app.env.FRIDAY_DEVICE_SERIAL}; the stage gets it as FRIDAY_DEVICE_SERIAL and FRIDAY_APP_ID.`
        : app.kind === 'desktop'
          ? `The desktop app is up and attachable at ${app.url}; the stage gets it as FRIDAY_CDP_URL.`
          : app.kind === 'other'
            ? `Nothing was started; the stage decides for itself how to exercise this task's change.`
            : `The product is up at ${app.url}; the stage gets it as FRIDAY_APP_URL.`,
  });
  const shims = toolShims.pathWithShims();
  ctx.stageEnv = {
    ...ctx.stageEnv,
    ...app.env,
    ...(settings.login ? { FRIDAY_APP_USER: settings.login.user, FRIDAY_APP_PASSWORD: settings.login.password } : {}),
    [shims.key]: shims.value,
    // The flow helper writes a frame a second here while it drives the
    // product; the task page shows it as the live view.
    FRIDAY_LIVE_DIR: liveFrames.prepare(runId),
  };
  return null;
}
