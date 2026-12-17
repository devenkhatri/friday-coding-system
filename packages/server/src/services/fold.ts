import fs from 'node:fs';
import path from 'node:path';
import { one } from '../db.js';
import type { ProjectRow, TaskRow } from '../db/rows.js';
import { RUNS_DIR, projectDir } from '../env.js';
import * as docs from './docs.js';
import { runClaude } from './claude.js';
import { runAs } from './builtinAgents.js';
import * as spec from './spec.js';
import * as taskUpdates from './taskUpdates.js';
import { HttpError, parseMarker, redactSecrets, truncate } from '../util.js';

// Folding rewrites the spec so updates asked for since it was written read as part
// of it, not as a postscript. A single-turn agent on the improve.ts pattern drafts
// the rewrite; it only ever proposes. Nothing is saved until a human reviews the
// draft and presses Save - see routes/tasks.ts.

const FOLD_MARKER = 'FRIDAY_FOLDED_SPEC';
// Same cap improve.ts puts on a human's draft before it enters a prompt.
const MAX_INPUT_CHARS = 8_000;
const MAX_DESCRIPTION_CHARS = 20_000;

export interface FoldProposal {
  current_description: string;
  proposed_description: string;
  update_ids: number[];
  next_version: number;
}

// The open updates a fold actually owns: an id from another task, or one already
// folded, is dropped rather than trusted.
function openSelected(taskId: number, updateIds: number[]): taskUpdates.TaskUpdate[] {
  const idSet = new Set(updateIds);
  return taskUpdates.openUpdates(taskId).filter(u => idSet.has(u.id));
}

// spec.record backdates a truthful v1 the first time a task's spec ever changes
// (see spec.ts), so the very next version is 2, not 1, for a task with no history yet.
function nextVersion(taskId: number): number {
  const current = spec.currentVersion(taskId);
  return current === 0 ? 2 : current + 1;
}

function foldPrompt(task: { title: string }, currentSpec: string, selected: taskUpdates.TaskUpdate[]): string {
  return [
    "You are Friday's spec editor. A task's spec is the description an agent rebuilds from when the task runs again. A human has asked for changes since it was written, and those changes currently live as separate update notes rather than as part of the spec.",
    'Rewrite the spec so the selected updates read as part of it - woven into context, what to build, and acceptance criteria - not as a postscript or a changelog tacked onto the end.',
    '## Task',
    `Title: ${task.title}`,
    '## Current spec',
    currentSpec || '(empty)',
    '## Updates to fold in',
    selected.map(u => `- (#${u.id}) ${truncate(u.body, 6000)}`).join('\n'),
    '## Rules',
    [
      '- Keep everything from the current spec that the updates do not touch or contradict.',
      '- Where an update changes something the spec already said, replace that part rather than appending a contradiction.',
      '- Where an update adds something new, place it where a reader would expect it - context, what to build, acceptance criteria, or constraints - not as a bullet list of "updates".',
      '- Write it as if it had been the spec all along: no "Update:" labels, no timestamps, no reference to update numbers.',
      "- Keep the human's intent exactly. Do not invent requirements neither the spec nor the updates state.",
    ].join('\n'),
    '## Output',
    `End your reply with a single line, raw JSON, no code fence: ${FOLD_MARKER} {"description":"..."}`,
    'The description is one JSON string with escaped newlines. It is a full replacement for the spec, not a diff or a summary of the change.',
  ].join('\n\n');
}

// Proposes a rewritten spec for the selected updates. Read-only, no worktree, never
// starts a run: it drafts text and hands it back, exactly like improve.ts's editor.
export async function proposeFold(taskId: number, updateIds: number[]): Promise<FoldProposal> {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) throw new HttpError(404, 'task not found');
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', task.project_id)!;

  const selected = openSelected(taskId, updateIds);
  if (!selected.length) throw new HttpError(400, 'select at least one open update to fold');

  const cwd = projectDir(project);
  if (!fs.existsSync(cwd)) throw new HttpError(400, `the project folder ${cwd} is missing`);
  // Documents the spec or the updates name with @doc:<slug>: the editor can read
  // what an update points at rather than paraphrase the pointer.
  const docsSection = docs.promptSection(
    docs.stage(
      docs.resolve(project.id, [task.description, ...selected.map(u => u.body)]),
      path.join(RUNS_DIR, `fold-task-${taskId}-files`, 'docs'),
    ),
  );
  const prompt = [foldPrompt(task, truncate(task.description, MAX_INPUT_CHARS), selected), docsSection]
    .filter(Boolean)
    .join('\n\n');

  const agent = runAs('fold');
  const handle = runClaude({
    cwd,
    outFile: path.join(RUNS_DIR, `fold-task-${taskId}-${Date.now()}.jsonl`),
    prompt,
    model: agent.model,
    effort: agent.effort,
    permissionMode: 'default',
    allowedTools: ['Read', 'Glob', 'Grep'],
    maxTurns: 4,
    timeoutMs: 2 * 60 * 1000,
  });
  const res = await handle.promise;
  if (!res.ok) throw new HttpError(502, `the fold agent failed: ${truncate(res.error ?? 'unknown failure', 300)}`);

  const parsed = parseMarker(res.resultText, FOLD_MARKER) as Record<string, unknown> | null;
  const description = typeof parsed?.description === 'string' ? parsed.description.trim() : '';
  if (!description) throw new HttpError(502, 'the fold agent returned no usable draft');

  return {
    current_description: task.description,
    proposed_description: redactSecrets(description).slice(0, MAX_DESCRIPTION_CHARS),
    update_ids: selected.map(u => u.id),
    next_version: nextVersion(taskId),
  };
}

export interface FoldedVersion {
  version: number;
  description: string;
  source: string;
  reason: string;
}

// Saves the human-reviewed draft as the next spec version and marks the folded
// updates against it. Everything else about the task - status, an active run's
// brief - is untouched.
export function saveFold(
  taskId: number,
  updateIds: number[],
  description: string,
  userId: number | null,
): FoldedVersion {
  const text = String(description ?? '').trim();
  if (!text) throw new HttpError(400, 'description cannot be empty');
  const selected = openSelected(taskId, updateIds);
  if (!selected.length) throw new HttpError(400, 'the selected updates are no longer open');

  const ids = selected.map(u => u.id);
  const reason = `Folded update${ids.length > 1 ? 's' : ''} #${ids.join(', #')}`;
  const version = spec.record(taskId, { description: text }, { source: 'fold', reason, userId });
  if (version == null) throw new HttpError(400, 'the spec did not change');
  for (const id of ids) taskUpdates.foldUpdate(taskId, id);
  return { version, description: text, source: 'fold', reason };
}
