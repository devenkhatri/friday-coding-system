import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, type Question, type Run, type TaskDetail } from '../../../api';
import { timeAgo, toastError, useToast } from '../../../ui';
import { elapsedLabel, firstLine } from '../../board/shared';

// Which of the seven states a task is in, said in one plain sentence
// (docs/task-page-plan.md, "Header"). Kept apart from the components so the
// wording - the part a product reviewer will want to re-tune - reads on its own,
// and so this file exports no component of its own.

export type StateId = 'notStarted' | 'stopped' | 'working' | 'needsYou' | 'failed' | 'review' | 'done';

export interface HeaderState {
  id: StateId;
  // The status line, in plain words. The review state adds its pull request as a
  // link rather than baking the URL into this string.
  line: string;
  pr: { url: string; label: string } | null;
  // The thread card Answer scrolls to: the step holding the open question. The
  // key mirrors buildThread's own (`stage-<runId>-<stageId>`), built from the
  // same run and stage the question row names.
  answerKey: string | null;
  // What that button is called. A plan gate is not a question to answer, it is
  // a plan to look at, so it says so; everything else asks for an answer.
  answerLabel: string | null;
  // How the dot beside the line reads, in StatusDot's vocabulary.
  dot: string;
  // Task #122: the open question is the counter agent's to answer right now,
  // on Autopilot - so nothing on the page summons the person for it, though
  // their answer would still win.
  deciding: boolean;
}

const DOT: Record<StateId, string> = {
  notStarted: 'pending',
  stopped: 'canceled',
  working: 'running',
  needsYou: 'waiting',
  failed: 'failed',
  review: 'done',
  done: 'done',
};

function latestRun(data: TaskDetail): Run | null {
  const byStart = [...data.runs].sort((a, b) => a.started_at.localeCompare(b.started_at) || a.id - b.id);
  return data.activeRun ?? byStart.at(-1) ?? null;
}

function latestPrUrl(data: TaskDetail): string | null {
  return [...data.runs].reverse().find(r => r.pr_url)?.pr_url ?? null;
}

// "PR #123" from a pull request URL, which ends in the number on GitHub and on
// the enterprise hosts that mirror its path shape.
function prBadge(url: string): { url: string; label: string } {
  const n = /(\d+)\/?$/.exec(url)?.[1];
  return { url, label: n ? `PR #${n}` : 'the pull request' };
}

// When the pull request landed, if anything recorded it: the run-log comment
// pr-watch.ts writes, else the approval it files alongside (`via: 'pr-merged'`).
function mergedAt(data: TaskDetail): string | null {
  const comment = data.comments.find(c => c.kind === 'friday' && /\bmerged\b/i.test(c.body ?? ''));
  if (comment) return comment.created_at;
  const approved = data.activity.find(a => {
    const via = a.data.via;
    return a.type === 'approved' && typeof via === 'string' && /merged/i.test(via);
  });
  return approved?.created_at ?? null;
}

function openQuestionOf(data: TaskDetail): Question | null {
  const active = data.activeRun;
  if (!active) return null;
  return data.questions.find(q => q.run_id === active.id && q.answer == null) ?? null;
}

// Whatever the gate is holding, in the words of the stage that holds it: a code
// workflow's gate is the plan, a video task's is the storyboard or the cut.
export function gateNoun(target: TaskDetail['target'], stageId: string, stageTitle: string): string {
  if (target !== 'video') return 'plan';
  return stageId === 'produce' ? 'cut' : stageTitle.trim().toLowerCase() || 'storyboard';
}

// The one primary action that is not an answer is a gate asking to be read.
// True for any gate button label (Review the plan, Review the cut, ...), so the
// header and the tab badge treat them all as "something to read", not "answer".
export const isReviewLabel = (label: string | null | undefined): boolean => !!label?.startsWith('Review the ');

// What Friday is waiting for, said as the thing the person actually has to do.
// The question's own text is the runner writing to itself ("Review the "Plan"
// stage output. Planned a...", "The "Test" stage failed: ..."), so only a
// free-form question from the agent is already words one person wrote for
// another; the rest are said again here, from the question's kind and the step
// it is parked on.
// A gate is the plan's on the plan step and the step's own hand-off anywhere else
// (a verify stage can hold one too, and an agent gate often does). A video task's
// gates are the storyboard and the cut.
function gateWhat(target: TaskDetail['target'], step: string, noun: string): string {
  if (target === 'video') return `the ${noun}`;
  return /plan/i.test(step) ? 'the plan' : `the ${step} step`;
}

function needsYouWords(
  question: Question,
  step: string,
  deciding: boolean,
  noun: string,
  gate: string,
): { line: string; answerLabel: string } {
  const reviewLabel = `Review the ${noun}`;
  // Task #122: the counter agent has this one, so the person is not being
  // summoned - though the answer button stays, since their answer would win.
  if (deciding) {
    const what = question.kind === 'gate' ? gate : question.kind === 'check' ? `the check on ${step}` : step;
    return {
      line: `Friday is deciding ${what} on Autopilot`,
      answerLabel: question.kind === 'gate' ? reviewLabel : 'Answer',
    };
  }
  if (question.kind === 'gate') return { line: `Friday needs your go-ahead on ${gate}`, answerLabel: reviewLabel };
  if (question.kind === 'failure') return { line: `Friday needs you · the ${step} step failed`, answerLabel: 'Answer' };
  if (question.kind === 'check')
    return { line: `Friday needs you · the check on ${step} did not pass`, answerLabel: 'Answer' };
  return { line: `Friday needs you · ${firstLine(question.question)}`, answerLabel: 'Answer' };
}

// Why this task cannot be deleted right now, or null when it can. The server
// refuses a delete while a run is active on the task, or on any subtask of a
// feature, so the page says so up front instead of offering a button that fails.
export function deleteBlockedReason(data: Pick<TaskDetail, 'task' | 'subtasks'>): string | null {
  if (data.task.status === 'running') return 'Stop the active run before deleting this task.';
  if (data.subtasks.some(s => s.status === 'running'))
    return 'A subtask is running. Stop it before deleting this feature.';
  return null;
}

export function headerState(data: TaskDetail): HeaderState {
  const run = latestRun(data);
  const question = openQuestionOf(data);
  const prUrl = latestPrUrl(data);
  const base = { pr: null, answerKey: null, answerLabel: null, deciding: false };

  const state = ((): Omit<HeaderState, 'dot'> => {
    if (data.activeRun && question) {
      const stage = data.activeRun.stages.find(s => s.id === question.stage_id) ?? null;
      const deciding = (data.decisions ?? []).some(d => d.verdict === 'pending' && d.question_id === question.id);
      const step = stage?.title ?? question.stage_id;
      const noun = gateNoun(data.target, question.stage_id, stage?.title ?? '');
      return {
        ...base,
        id: 'needsYou',
        ...needsYouWords(question, step, deciding, noun, gateWhat(data.target, step, noun)),
        answerKey: `stage-${question.run_id}-${question.stage_id}`,
        deciding,
      };
    }
    if (data.activeRun) {
      const active = data.activeRun;
      const step = active.stages[active.stage_index];
      const where = step ? `${step.title}, step ${active.stage_index + 1} of ${active.stages.length}` : 'starting up';
      return { ...base, id: 'working', line: `Friday is working · ${where} · ${elapsedLabel(active.started_at)}` };
    }
    // A follow-up's revise stage registers as data.activeRun above and reads as
    // "working" on its own; this covers the re-verify it can then trigger, which
    // runs detached with no run of its own (services/reverify.ts) but still means
    // the task is not actually ready for anyone to review yet.
    if (data.reverify?.running) {
      const since = data.reverify.started_at ?? data.task.updated_at ?? data.task.created_at;
      return { ...base, id: 'working', line: `Friday is re-verifying the change · ${elapsedLabel(since)}` };
    }
    if (data.task.status === 'review')
      return { ...base, id: 'review', line: 'Ready for your review', pr: prUrl ? prBadge(prUrl) : null };
    if (data.task.status === 'done') {
      // A feature's own "shipped" summary says "merged" too; it is not a merge of the
      // umbrella, which has no pull request, so only a task without subtasks reads one.
      const merged = data.subtasks.length > 0 ? null : mergedAt(data);
      const when = merged ? `merged ${timeAgo(merged)}` : timeAgo(run?.finished_at ?? data.task.updated_at);
      return { ...base, id: 'done', line: when ? `Done · ${when}` : 'Done' };
    }
    if (run?.status === 'failed') {
      const failed = [...run.stages].reverse().find(s => s.status === 'failed');
      return {
        ...base,
        id: 'failed',
        line: failed ? `Stopped: the ${failed.title} step failed` : `Stopped: ${run.error ?? 'the run failed'}`,
      };
    }
    // Canceled and never picked up again reads as not started, but says who
    // stopped it rather than pretending the work never happened.
    if (run?.status === 'canceled')
      return { ...base, id: 'stopped', line: `Stopped by you · ${timeAgo(run.finished_at ?? run.started_at)}` };
    // An umbrella never runs itself; its status is derived from its subtasks, so
    // while any of them is under way it reads as working rather than "not started".
    if (data.subtasks.length > 0 && data.task.status === 'running') {
      const done = data.subtasks.filter(t => t.status === 'done').length;
      return {
        ...base,
        id: 'working',
        line: `Friday is working through its subtasks · ${done} of ${data.subtasks.length} done`,
      };
    }
    return { ...base, id: 'notStarted', line: 'Not started yet' };
  })();

  return { ...state, dot: DOT[state.id] };
}

// Stopping a run is a decision with a consequence - the step in flight is
// killed, but the branch and worktree are kept - so it confirms, and says what
// survives. Shared by the header's primary Stop and the menu's.
export function useStopRun(runId: number | null) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const run = async () => {
    if (runId == null) return;
    if (
      !confirm(
        'Stop this task?\n\nThe stage running right now is killed. The branch and everything committed so far are kept, and the task goes back to Ready.',
      )
    )
      return;
    setBusy(true);
    try {
      await api.post(`/api/runs/${runId}/cancel`);
      toast('Stopped. The branch was kept.');
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return { run, busy };
}
