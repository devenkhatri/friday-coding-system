import fs from 'node:fs';
import path from 'node:path';
import { one, many, insert, update, parseJson } from '../db.js';
import type { TaskRow, RepoRow, RunRow, CommentRow, ProjectRow } from '../db/rows.js';
import type { StageState } from '@friday/shared';
import { runClaude } from './claude.js';
import { runAs } from './builtinAgents.js';
import { READONLY_TOOLS } from '../workflow-schema.js';
import { CHATS_DIR, projectDir } from '../env.js';
import { taskRepos } from './tasks.js';
import { nowIso, truncate, redactSecrets, HttpError, errorMessage } from '../util.js';
import { emitState } from '../sse.js';

// The read-only agent behind the box's "Ask a question instead" item.
//
// It exists to answer questions about one task - why a plan chose what it chose,
// what a stage actually did, what a file it touched is for - and it is deliberately
// the least powerful agent in Friday: read-only tools, no branch, no worktree, no
// ability to start or change anything. Asking it something has no effect on a run
// that is in flight, which is the promise that menu item makes.
//
// Steering a run is a different act with a different control: the box at the
// bottom of the task. This service never reaches a run itself.
//
// It is shaped like services/chat.ts because the problem is the same - a resumable
// conversation against the Claude CLI - but the transcript is the task's own comment
// thread rather than a private one, so a reply is simply another comment.

const MAX_CONTEXT_COMMENTS = 20;

// Answers land as comments of their own kind so the thread can tell three voices
// apart: people, the discussion agent, and Friday's own run bookkeeping.
export const DISCUSSION_KIND = 'assistant';

type Task = Pick<TaskRow, 'id' | 'project_id' | 'title' | 'description' | 'status'>;

const running = new Set<number>();

export function isAnswering(taskId: number): boolean {
  return running.has(taskId);
}

function taskOrThrow(taskId: number): Task {
  // tasks.repo_id was dropped in favor of the task_repos join table (see
  // db/rows.ts); a task's repo, if any, is looked up through taskRepos() below.
  const task = one<Task>('SELECT id, project_id, title, description, status FROM tasks WHERE id = ?', taskId);
  if (!task) throw new HttpError(404, 'task not found');
  return task;
}

// Everything the agent is allowed to know, assembled from what Friday already has.
// It reads rather than investigates: the point is a fast, grounded answer about this
// task, not another run.
function buildPrompt(task: Task, question: string, cwd: string): string {
  const repoIds = taskRepos(task.id);
  const repo = repoIds.length
    ? one<Pick<RepoRow, 'name' | 'path' | 'default_branch'>>(
        'SELECT name, path, default_branch FROM repos WHERE id = ?',
        repoIds[0],
      )
    : null;
  const runs = many<
    Pick<RunRow, 'id' | 'workflow_name' | 'status' | 'stages' | 'branch' | 'pr_url' | 'diff_stat' | 'error'>
  >(
    `SELECT id, workflow_name, status, stages, branch, pr_url, diff_stat, error FROM runs WHERE task_id = ? ORDER BY id`,
    task.id,
  );
  const last = runs.at(-1);
  const stages = last ? parseJson<StageState[]>(last.stages, []) : [];
  const comments = many<Pick<CommentRow, 'kind' | 'body'> & { user_name: string | null }>(
    `SELECT c.kind, c.body, u.name AS user_name FROM comments c LEFT JOIN users u ON u.id = c.user_id
     WHERE c.task_id = ? ORDER BY c.id DESC LIMIT ?`,
    task.id,
    MAX_CONTEXT_COMMENTS,
  ).reverse();

  const lines: string[] = [
    'You are Friday, answering a question in the discussion thread of one task.',
    '',
    'What you are for: explaining this task and what was done on it, to the people working on it. Read whatever you need from the repo to answer well.',
    "What you must not do: you cannot change anything. You have read-only tools, you are not in the task's worktree, and nothing you say here reaches a run that is in progress. If someone is asking you to change the work, say so plainly and tell them to use the box at the bottom of the task to steer it while it is going, or to ask for a quick change once it is finished.",
    'Answer in a few sentences. Be concrete and cite files, stages or plan sections by name. If the answer is not in what you can see, say that rather than guessing.',
    '',
    `## Task #${task.id}: ${task.title}`,
    `Status: ${task.status}`,
  ];
  if (repo) lines.push(`Repository: ${repo.name} at ${repo.path} (base branch ${repo.default_branch})`);
  if (task.description?.trim()) lines.push('', '### Spec', task.description.trim());

  if (runs.length) {
    lines.push('', `### Runs (${runs.length})`);
    for (const r of runs) {
      lines.push(
        `- Run ${r.id}: workflow "${r.workflow_name}", ${r.status}${r.pr_url ? `, PR ${r.pr_url}` : ''}${r.error ? `, error: ${truncate(r.error, 200)}` : ''}`,
      );
    }
    if (stages.length) {
      // stages is only ever non-empty when last is set (see its definition above).
      lines.push('', `### Stages of the latest run (branch ${last!.branch})`);
      for (const s of stages) {
        lines.push(`- ${s.title} [${s.status}]${s.summary ? `: ${truncate(s.summary, 400)}` : ''}`);
      }
    }
    if (last?.diff_stat) lines.push('', `Diff: ${last.diff_stat}`);
  }

  if (comments.length) {
    lines.push('', '### The discussion so far');
    for (const c of comments) {
      const who =
        c.kind === DISCUSSION_KIND ? 'You' : c.kind === 'friday' ? 'Friday (run log)' : (c.user_name ?? 'Someone');
      lines.push(`- ${who}: ${truncate(c.body, 400)}`);
    }
  }

  lines.push(
    '',
    `You are running in ${cwd}, the project folder, which holds the project's repos.`,
    '',
    '## The question',
    question,
  );
  return lines.join('\n');
}

// Ask the thread's agent something. The question has already been stored as a
// human comment by the caller; this adds the reply.
export async function ask(taskId: number, question: string): Promise<void> {
  const task = taskOrThrow(taskId);
  if (running.has(taskId)) throw new HttpError(400, 'the discussion agent is still answering the previous question');
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', task.project_id);
  if (!project) throw new HttpError(400, 'the project for this task no longer exists');
  const cwd = projectDir(project);
  if (!fs.existsSync(cwd)) throw new HttpError(400, `the project folder ${cwd} is missing`);

  running.add(taskId);
  emitState({ project_id: task.project_id, task_id: taskId });
  try {
    const agent = runAs('discussion');
    const res = await runClaude({
      cwd,
      outFile: path.join(CHATS_DIR, `discussion-${taskId}-${Date.now()}.jsonl`),
      prompt: buildPrompt(task, question, cwd),
      model: agent.model,
      effort: agent.effort,
      permissionMode: 'default',
      allowedTools: READONLY_TOOLS,
      maxTurns: 20,
      timeoutMs: 5 * 60 * 1000,
    }).promise;

    const body = redactSecrets((res.resultText ?? '').trim());
    insert('comments', {
      task_id: taskId,
      kind: DISCUSSION_KIND,
      user_id: null,
      body:
        body ||
        (res.ok ? '(no answer)' : `I could not answer that: ${truncate(res.error ?? 'the session failed', 300)}`),
      created_at: nowIso(),
    });
    if (res.costUsd) {
      const run = one<Pick<RunRow, 'id' | 'cost_usd'>>(
        'SELECT id, cost_usd FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT 1',
        taskId,
      );
      if (run) update('runs', run.id, { cost_usd: (run.cost_usd ?? 0) + res.costUsd });
    }
  } catch (err) {
    insert('comments', {
      task_id: taskId,
      kind: DISCUSSION_KIND,
      user_id: null,
      body: `I could not answer that: ${truncate(errorMessage(err), 300)}`,
      created_at: nowIso(),
    });
  } finally {
    running.delete(taskId);
    emitState({ project_id: task.project_id, task_id: taskId });
  }
}
