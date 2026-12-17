import path from 'node:path';
import { changedSpecs, resolveBaseRef } from '@friday/e2e/changed';
import { one, insert, update } from '../db.js';
import type { TaskRow } from '../db/rows.js';
import { ROOT } from '../env.js';
import * as runner from './runner.js';
import * as appUnderTest from './appUnderTest.js';
import * as evidence from './evidence.js';
import * as attachments from './attachments.js';
import * as toolShims from './toolShims.js';
import * as liveFrames from './liveFrames.js';
import { bus, emitState, taskScope } from '../sse.js';
import { HttpError, nowIso, truncate, errorMessage } from '../util.js';
import * as verificationDiscovery from './verificationDiscovery.js';
import type { VerificationSettings } from './verification.js';

// Re-verify: record the branch's own flows again against the build as it is
// now, without an agent. The product is started from the task's worktree per
// the project's recipe, the flows a "Verify" stage committed under
// e2e/friday/ on this branch run through friday-e2e, and every one of them
// lands as a new evidence set beside the previous ones.
//
// "The branch's own" is the whole point: a repository accumulates a flow per
// task under e2e/friday/, and evidence on a ticket is meant to prove what that
// ticket changed. So the selection is exactly the Verify stage's - `friday-e2e
// run --changed`, diffed against the run's base branch - and never the whole
// accumulated suite, which would fill the Evidence tab with other tasks' work.
// Cheap enough to press after any follow-up -
// and a follow-up asked for from the box at the bottom of the task presses it
// itself, through the 'followup_applied' event the runner raises once the
// change has landed.
//
// One re-verify per task at a time, and never beside a live run: both would
// be driving the same worktree.

const SPEC_DIR = path.join('e2e', 'friday');
const E2E_TIMEOUT_MS = 20 * 60 * 1000;
const e2eBin = () => process.env.FRIDAY_E2E_BIN ?? path.join(ROOT, 'packages', 'e2e', 'bin', 'run.mjs');

const active = new Map<number, { started_at: string }>();

export function status(taskId: number): { running: boolean; started_at: string | null } {
  const a = active.get(taskId);
  return { running: !!a, started_at: a?.started_at ?? null };
}

// The flows this branch itself added or changed, relative to the run's base
// branch. Asked through the flow helper's own selector rather than a second
// copy of it here, so this answer and what `friday-e2e run --changed` goes on
// to run can never disagree about which flows are this task's own.
function ownFlows(worktree: string, baseBranch: string | null): string[] {
  return changedSpecs({
    cwd: worktree,
    specDir: SPEC_DIR,
    baseRef: resolveBaseRef(worktree, { FRIDAY_BASE_BRANCH: baseBranch ?? undefined }),
  });
}

// Whether a "Verify" stage has ever committed a flow on this
// branch - the one thing that decides whether re-verify has anything to run.
// Flows other tasks left in the repository do not count: re-running those would
// record someone else's work as this task's evidence.
// Exported for services/generateEvidence.ts, which asks the same question to
// choose between this agent-free path and an agent that writes the first flow.
export function hasFlows(worktree: string, baseBranch: string | null): boolean {
  return ownFlows(worktree, baseBranch).length > 0;
}

const say = (taskId: number, body: string) => {
  insert('comments', { task_id: taskId, kind: 'friday', user_id: null, body, created_at: nowIso() });
  emitState(taskScope(taskId));
};

// The project's recipe for starting its product: the saved one, or one worked
// out now by discovery (services/verificationDiscovery). Discovery outside a run
// takes the project's app slot for its test start and gives it back, so the
// caller starts the product itself afterwards holding nothing - which is also
// why this must never be called by something that already holds the slot.
// It can take minutes, so it is reached from the detached recording, never the
// request. A project discovery could not crack gets a comment saying what
// failed and that the next run of a verify stage will ask, and reads as null.
async function requireVerificationSettings(
  taskId: number,
  projectId: number,
  worktree: string,
  baseBranch: string | null,
): Promise<VerificationSettings | null> {
  const res = await verificationDiscovery.ensureRecipe(projectId, worktree, {
    slot: 'acquire',
    label: `reverify-${taskId}`,
    baseBranch: baseBranch ?? undefined,
    holder: { runId: 0, runNumber: 0, stageTitle: 'Re-verify' },
    onNote: text => say(taskId, text),
    onEvidence: (title, text) =>
      attachments.save({
        data: Buffer.from(truncate(text, 20_000), 'utf8'),
        filename: 'reverify-output.txt',
        mediaType: 'text/plain',
        ownerKind: 'task',
        ownerId: taskId,
        kind: 'evidence',
        title: `Re-verify: ${title.toLowerCase()}`,
        userId: null,
      }),
  });
  if (res.status === 'ready') return res.settings;
  if (res.status === 'stuck')
    say(
      taskId,
      `Re-verify could not work out how to start this product: ${truncate(res.reason, 400)}. The next run of a verify stage will ask.`,
    );
  return null;
}

// Checks everything that can be checked up front and answers at once; the
// recording itself runs detached and reports through a comment on the ticket.
export async function request(taskId: number, userId: number | null): Promise<{ running: true; started_at: string }> {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) throw new HttpError(404, 'task not found');
  if (active.has(taskId)) throw new HttpError(400, 'this task is being re-verified right now');
  if (runner.getActiveRun(taskId)) throw new HttpError(400, 'a run is in progress; re-verify once it finishes');
  const last = await runner.ensureTaskWorktree(taskId);
  if (!last)
    throw new HttpError(
      400,
      'the branch this task worked on is gone, so there is nothing to verify; rerun the task instead',
    );
  if (!hasFlows(last.worktree, last.base_branch))
    throw new HttpError(
      400,
      `no flows are recorded on this branch yet; a "Verify" stage writes them under ${SPEC_DIR.split(path.sep).join('/')}/`,
    );

  const started_at = nowIso();
  // A follow-up's finalize already moved the task to 'review' by the time its
  // 'followup_applied' event reaches us here, but the recording this re-verify
  // is about to make is what a reviewer is meant to judge - so the task must
  // not read as reviewable (or, pressed by hand on a 'done' task, as finished)
  // until this finishes. Restored below, unless something else changed it
  // (e.g. a human) while we were recording.
  const resumeStatus = task.status;
  if (resumeStatus === 'review' || resumeStatus === 'done')
    update('tasks', taskId, { status: 'running', updated_at: nowIso() });
  active.set(taskId, { started_at });
  runner.activity(taskId, userId, 'reverify_started', { run_id: last.id });
  emitState({ project_id: task.project_id, task_id: taskId });
  void perform(taskId, task.project_id, last).finally(() => {
    active.delete(taskId);
    // Only ours to restore if the task is still 'running' for no run of its
    // own - a real run that started while we recorded owns that status now,
    // and must not be knocked back to what this re-verify found on entry.
    const now = one<Pick<TaskRow, 'status'>>('SELECT status FROM tasks WHERE id = ?', taskId);
    if (now?.status === 'running' && !runner.getActiveRun(taskId))
      update('tasks', taskId, { status: resumeStatus, updated_at: nowIso() });
    emitState({ project_id: task.project_id, task_id: taskId });
  });
  return { running: true, started_at };
}

async function perform(taskId: number, projectId: number, last: runner.RunRow): Promise<void> {
  let app: appUnderTest.RunningApp | null = null;
  try {
    const settings = await requireVerificationSettings(taskId, projectId, last.worktree, last.base_branch);
    if (!settings) {
      runner.activity(taskId, null, 'reverify_failed', { error: 'no recipe for starting the product' });
      return;
    }
    app = await appUnderTest.start(settings, {
      worktree: last.worktree,
      label: `reverify-${taskId}`,
      // What --changed below diffs against, handed over as FRIDAY_BASE_BRANCH
      // exactly as a Verify stage hands it over (runner/stage.ts).
      baseBranch: last.base_branch ?? undefined,
    });
    const shims = toolShims.pathWithShims();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      [shims.key]: shims.value,
      ...app.env,
      FORCE_COLOR: '0',
      CI: '1',
      ...(settings.login ? { FRIDAY_APP_USER: settings.login.user, FRIDAY_APP_PASSWORD: settings.login.password } : {}),
      // The live view rides on the run the flows were recorded for.
      FRIDAY_LIVE_DIR: liveFrames.prepare(last.id),
    };
    const res = await appUnderTest.runToExit(
      `"${process.execPath}" "${e2eBin()}" run --changed`,
      last.worktree,
      env,
      E2E_TIMEOUT_MS,
    );
    liveFrames.clear(last.id);
    // friday-e2e prints the items to attach as its last JSON line, the same
    // line an agent would paste into its stage result.
    const line = res.output
      .split('\n')
      .map(l => l.trim())
      .reverse()
      .find(l => l.startsWith('[{'));
    const items: { dir?: unknown; manifest?: unknown }[] = line
      ? (JSON.parse(line) as { dir?: unknown; manifest?: unknown }[])
      : [];
    const sets: evidence.EvidenceSet[] = [];
    for (const item of items) {
      const r = evidence.collectSet(
        { taskId, runId: last.id, stageId: 'reverify', stageTitle: 'Re-verify', round: null, worktree: last.worktree },
        item,
      );
      if (r.set) sets.push(r.set);
    }
    if (!sets.length)
      throw new Error(
        `the flows produced no evidence (friday-e2e exit ${res.code ?? 'none'})\n${truncate(res.output.trim(), 800)}`,
      );

    const failed = sets.filter(s => s.status !== 'passed');
    // Drift from a pinned baseline is worth a word even when every step passed:
    // a flow can pass and still look different.
    const drifted = sets.filter(s => s.drift && s.drift.changed > 0);
    const driftNote = drifted.length
      ? ` ${drifted.map(s => `"${s.flow}" drifted from its baseline in ${s.drift!.changed} of ${s.drift!.compared} steps`).join('; ')}.`
      : '';
    const body =
      (failed.length
        ? `Re-verified against the current build: ${failed.map(s => `"${s.flow}" failed at "${s.steps.find(st => st.status === 'failed')?.name ?? 'the end'}"`).join('; ')}.`
        : `Re-verified against the current build: ${sets.map(s => `"${s.flow}"`).join(', ')} passed.`) +
      driftNote +
      ' See the review on the task.';
    runner.activity(taskId, null, 'reverified', { sets: sets.map(s => s.id), failed: failed.length });
    say(taskId, body);
  } catch (err) {
    const output = err instanceof appUnderTest.AppStartError ? err.output : '';
    if (output.trim()) {
      attachments.save({
        data: Buffer.from(truncate(output, 20_000), 'utf8'),
        filename: 'reverify-output.txt',
        mediaType: 'text/plain',
        ownerKind: 'task',
        ownerId: taskId,
        kind: 'evidence',
        title: 'Re-verify: product start output',
        userId: null,
        runId: last.id,
        stageId: 'reverify',
      });
    }
    runner.activity(taskId, null, 'reverify_failed', { error: truncate(errorMessage(err), 300) });
    say(taskId, `Re-verify could not complete: ${truncate(errorMessage(err), 600)}`);
  } finally {
    if (app) await app.stop().catch(() => {});
  }
}

// A follow-up asked for from the box at the bottom of the task re-records the
// flows once it has applied. Wired once at boot.
const onFollowupApplied = (p: { task_id: number; user_id: number | null; reverify?: boolean }) => {
  if (!p?.reverify) return;
  request(p.task_id, p.user_id ?? null).catch((err: unknown) =>
    say(p.task_id, `The change applied, but re-verifying it could not start: ${truncate(errorMessage(err), 400)}`),
  );
};

export function listen(): void {
  bus.on('followup_applied', onFollowupApplied);
}

export function stopListening(): void {
  bus.off('followup_applied', onFollowupApplied);
}
