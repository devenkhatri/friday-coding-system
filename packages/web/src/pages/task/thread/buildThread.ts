// The thread, built once per render from a TaskDetail and the active run's live
// event stream. Pure and component-free (docs/task-page-plan.md, "Step 2: the
// thread model") - Step 3 turns each ThreadItem into a card, this file only
// decides which cards exist and in what order.

import {
  ADDRESSED_TO_FRIDAY,
  type Followup,
  type ProposedFollowUp,
  type Question,
  type Run,
  type RunEvent,
  type RunMessage,
  type StageState,
  type TaskDetail,
} from '../../../api';
import { faceFor, replyFor } from './face';
import { activitySystemLine, commentSystemLine } from './systemLine';
import type {
  AskItem,
  FollowupItem,
  MessageItem,
  NoteItem,
  ProgressRow,
  ProgressStep,
  ReplyItem,
  ReviewItem,
  RunItem,
  StageItem,
  SystemItem,
  ThreadItem,
} from './types';

// ---------- small shared helpers ----------

function byId<T extends { id: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => a.id - b.id);
}

// Whether a question is still one a person can act on. Not "has no answer": a
// run canceled at its gate - or left behind when a later run started on the same
// task - keeps its unanswered question for good, and the server refuses to take
// an answer to it ("this run is no longer waiting"). A card that kept offering
// the buttons would be offering a click that cannot land, so every card asks
// this instead (task #120).
export function awaitsAnswer(run: Run, question: Question | null | undefined): boolean {
  return !!question && question.answer == null && run.status === 'waiting';
}

function byStartedAt(runs: Run[]): Run[] {
  return [...runs].sort((a, b) => a.started_at.localeCompare(b.started_at) || a.id - b.id);
}

// A follow-up run is one a followup row points to - it never gets a run/stage
// card of its own, only the followup item does (docs/task-page-plan.md's "Live
// behaviour": the run exists purely to carry out the change).
function followupRunIds(detail: TaskDetail): Set<number> {
  const ids = new Set<number>();
  for (const f of detail.followups) if (f.run_id != null) ids.add(f.run_id);
  return ids;
}

// ---------- per-card builders ----------

function buildAsk(detail: TaskDetail): AskItem {
  const attachments = detail.attachments ?? [];
  return {
    kind: 'ask',
    at: detail.task.created_at,
    key: 'ask',
    task: detail.task,
    // Everything a person attached to the task, except the two kinds that
    // belong elsewhere on the page: one still staged in the box for a message
    // nobody has sent yet (sent_at null), and one that went out with a message
    // of its own, which shows in that bubble. A payload carrying neither field
    // predates the distinction and reads as part of the ask, which is where it
    // has always been shown.
    inputFiles: byId(attachments.filter(a => a.kind !== 'evidence' && a.sent_at !== null && a.message_id == null)),
    addenda: byId(
      detail.updates.filter(u => u.source === 'manual' || u.source === 'run_message' || u.source === 'intervention'),
    ),
  };
}

// A stage reads as the plan gate when it carries a 'gate' question, or - for a
// stage that finished with nothing left open, or an older run predating gate
// questions - when its id or title says "plan". Renaming the seeded stage titles
// is out of scope for this program, so the name match is a fallback, not the
// primary signal.
function isPlanStage(stage: StageState, questions: Question[]): boolean {
  return questions.some(q => q.kind === 'gate') || /plan/i.test(stage.id) || /plan/i.test(stage.title);
}

function buildStage(
  detail: TaskDetail,
  run: Run,
  stage: StageState,
  stageIndex: number,
  events: RunEvent[],
): StageItem {
  const questions = byId(detail.questions.filter(q => q.run_id === run.id && q.stage_id === stage.id));
  const attachments = detail.attachments ?? [];
  const sets = detail.evidence_sets ?? [];
  const live = run.id === detail.activeRun?.id && stage.status === 'running';
  return {
    kind: 'stage',
    at: stage.started_at ?? run.started_at,
    key: `stage-${run.id}-${stage.id}`,
    run,
    stage,
    stageIndex,
    questions,
    openQuestion: questions.find(q => awaitsAnswer(run, q)) ?? null,
    messages: byId((detail.messages ?? []).filter(m => m.run_id === run.id && m.stage_id === stage.id)),
    evidence: byId(attachments.filter(a => a.kind === 'evidence' && a.run_id === run.id && a.stage_id === stage.id)),
    sets: byId(sets.filter(s => s.run_id === run.id && s.stage_id === stage.id)),
    live,
    face: live ? faceFor(events) : { text: null, activity: null },
    isPlan: isPlanStage(stage, questions),
  };
}

// The follow-up a finished run recommends, if it recommends one: the last
// stage that got that far is the one that had the whole picture (an
// Investigate run's Report stage, after its Investigate stage), so its
// proposal is the run's, and an earlier stage's is superseded rather than
// offered alongside it.
function proposedFollowUp(run: Run): ProposedFollowUp | null {
  for (let i = run.stages.length - 1; i >= 0; i--) {
    const proposed = run.stages[i].proposed_task;
    if (run.stages[i].status === 'done' && proposed?.title.trim()) return proposed;
  }
  return null;
}

function buildReview(detail: TaskDetail, run: Run, approvedRunId: number | null): ReviewItem {
  const attachments = detail.attachments ?? [];
  const sets = detail.evidence_sets ?? [];
  return {
    kind: 'review',
    at: run.finished_at ?? run.started_at,
    key: `review-${run.id}`,
    run,
    summaries: run.stages.filter(s => s.status === 'done' && s.summary.trim() !== ''),
    evidence: byId(attachments.filter(a => a.kind === 'evidence' && a.run_id === run.id)),
    sets: byId(sets.filter(s => s.run_id === run.id)),
    prUrl: run.pr_url,
    approved: detail.task.status === 'done' && run.id === approvedRunId,
    proposed: proposedFollowUp(run),
  };
}

function buildMessage(detail: TaskDetail, run: Run, message: RunMessage, events: RunEvent[]): MessageItem {
  return {
    kind: 'message',
    at: message.created_at,
    key: `message-${message.id}`,
    run,
    message,
    files: byId((detail.attachments ?? []).filter(a => a.kind !== 'evidence' && a.message_id === message.id)),
    reply: replyFor(message, run, detail.activeRun, events),
  };
}

function buildFollowup(detail: TaskDetail, followup: Followup): FollowupItem {
  const run = followup.run_id != null ? (detail.runs.find(r => r.id === followup.run_id) ?? null) : null;
  const update =
    detail.updates.find(
      u =>
        u.source === 'followup' &&
        u.body === followup.instruction &&
        (u.run_id === followup.run_id || u.run_id == null),
    ) ?? null;
  const sets = (detail.evidence_sets ?? []).filter(s => followup.run_id != null && s.run_id === followup.run_id);
  return {
    kind: 'followup',
    at: followup.created_at,
    key: `followup-${followup.id}`,
    followup,
    run,
    update,
    sets: byId(sets),
  };
}

function systemItemsFromActivity(detail: TaskDetail): SystemItem[] {
  const items: SystemItem[] = [];
  for (const a of detail.activity) {
    const line = activitySystemLine(a);
    if (!line) continue;
    items.push({
      kind: 'system',
      at: a.created_at,
      key: `activity-${a.id}`,
      text: line.text,
      tone: line.tone,
      activity: a,
      comment: null,
    });
  }
  return items;
}

function commentItems(detail: TaskDetail): (SystemItem | NoteItem | ReplyItem)[] {
  const items: (SystemItem | NoteItem | ReplyItem)[] = [];
  for (const c of detail.comments) {
    if (c.kind === 'friday') {
      const line = commentSystemLine(c);
      if (line)
        items.push({
          kind: 'system',
          at: c.created_at,
          key: `comment-${c.id}`,
          text: line.text,
          tone: line.tone,
          activity: null,
          comment: c,
        });
    } else if (c.kind === 'user') {
      items.push({
        kind: 'note',
        at: c.created_at,
        key: `comment-${c.id}`,
        comment: c,
        toFriday: ADDRESSED_TO_FRIDAY.test(c.body ?? ''),
      });
    } else if (c.kind === 'assistant') {
      items.push({ kind: 'reply', at: c.created_at, key: `comment-${c.id}`, comment: c });
    }
  }
  return items;
}

// ---------- ordering ----------

// Every card but the ask carries a sort key alongside it: `at` is the primary
// order, and the rest exist purely to break a tie the same way every time - a
// run's own cards stay in run order, and within one run a stage stays in index
// order, even when two stages both fall back to the run's own started_at because
// neither ever recorded its own.
const KIND_RANK: Record<Exclude<ThreadItem['kind'], 'ask'>, number> = {
  run: 0,
  stage: 1,
  message: 2,
  followup: 3,
  review: 4,
  system: 5,
  note: 6,
  reply: 7,
};

interface Ordered {
  item: ThreadItem;
  at: string;
  runRank: number;
  stageRank: number;
  kindRank: number;
}

const UNRANKED = Number.MAX_SAFE_INTEGER;
// The run line itself sorts before stage 0, not after every stage - lower than
// any real stage index (which starts at 0), the mirror image of UNRANKED above.
const BEFORE_STAGES = -1;

export function buildThread(detail: TaskDetail, events: RunEvent[] = []): ThreadItem[] {
  const followupIds = followupRunIds(detail);
  const allRuns = byStartedAt(detail.runs);
  const runRankMap = new Map(allRuns.map((r, i) => [r.id, i]));
  const nonFollowupRuns = allRuns.filter(r => !followupIds.has(r.id));
  let approvedRunId: number | null = null;
  for (let i = nonFollowupRuns.length - 1; i >= 0; i--) {
    if (nonFollowupRuns[i].status === 'done') {
      approvedRunId = nonFollowupRuns[i].id;
      break;
    }
  }

  const entries: Ordered[] = [];
  const push = (item: ThreadItem, runId: number | null, stageRank = UNRANKED) => {
    entries.push({
      item,
      at: item.at,
      runRank: runId != null ? (runRankMap.get(runId) ?? UNRANKED) : UNRANKED,
      stageRank,
      kindRank: KIND_RANK[item.kind as Exclude<ThreadItem['kind'], 'ask'>],
    });
  };

  nonFollowupRuns.forEach((run, i) => {
    const runItem: RunItem = {
      kind: 'run',
      at: run.started_at,
      key: `run-${run.id}`,
      run,
      index: i + 1,
      total: nonFollowupRuns.length,
    };
    push(runItem, run.id, BEFORE_STAGES);
    run.stages.forEach((stage, stageIndex) => {
      if (stage.status === 'pending') return;
      push(buildStage(detail, run, stage, stageIndex, events), run.id, stageIndex);
    });
    if (run.status === 'done') push(buildReview(detail, run, approvedRunId), run.id, UNRANKED);
  });

  for (const m of detail.messages ?? []) {
    const run = allRuns.find(r => r.id === m.run_id);
    if (!run) continue;
    const stageRank = run.stages.findIndex(s => s.id === m.stage_id);
    push(buildMessage(detail, run, m, events), run.id, stageRank < 0 ? UNRANKED : stageRank);
  }

  for (const f of detail.followups) push(buildFollowup(detail, f), f.run_id, UNRANKED);

  for (const item of systemItemsFromActivity(detail)) push(item, null);
  for (const item of commentItems(detail)) push(item, null);

  entries.sort((a, b) => {
    const at = a.at.localeCompare(b.at);
    if (at !== 0) return at;
    if (a.runRank !== b.runRank) return a.runRank - b.runRank;
    if (a.stageRank !== b.stageRank) return a.stageRank - b.stageRank;
    return a.kindRank - b.kindRank;
  });

  return [buildAsk(detail), ...entries.map(e => e.item)];
}

// ---------- progress strip ----------

function stepsFor(run: Run): ProgressStep[] {
  return run.stages.map((s, i) => ({
    id: s.id,
    title: s.title,
    status: s.status,
    current: i === run.stage_index,
    key: `${run.id}-${s.id}`,
  }));
}

function sameMinute(a: string, b: string): boolean {
  return a.slice(0, 16) === b.slice(0, 16);
}

// The run(s) the progress strip shows, in order of preference: the run in
// flight; on a task already settled (in review, or done) the last run that
// actually finished, since a later attempt that died at step one would
// otherwise paint the whole strip grey on finished work; else the latest
// attempt. A task spanning several repos started its runs together, so every
// run that began within the same minute as that reference run gets its own row,
// named by repository (docs/task-page-plan.md's "Progress strip": "A task
// running on two repositories shows one row per repository").
export function buildProgress(detail: TaskDetail): ProgressRow[] {
  const followupIds = followupRunIds(detail);
  const nonFollowup = detail.runs.filter(r => !followupIds.has(r.id));
  const inOrder = byStartedAt(nonFollowup);
  const settled = detail.task.status === 'review' || detail.task.status === 'done';
  const reference =
    detail.activeRun ??
    (settled ? [...inOrder].reverse().find(r => r.status === 'done') : null) ??
    inOrder.at(-1) ??
    null;
  if (!reference) return [];

  const byRunId = new Map(nonFollowup.map(r => [r.id, r]));
  byRunId.set(reference.id, reference);

  const manyRepos = detail.task.repo_ids.length > 1;
  const rows = manyRepos
    ? [...byRunId.values()].filter(r => sameMinute(r.started_at, reference.started_at))
    : [reference];

  return byStartedAt(rows).map(run => ({ run, steps: stepsFor(run) }));
}
