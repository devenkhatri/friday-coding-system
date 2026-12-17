import type { TaskDraftRow } from '../../db/rows.js';
import type { EffortLevel } from '@friday/shared';

// Constants and interfaces shared between prompt.ts (what the drafter is
// told) and index.ts (what happens with its answer). Kept in their own file
// so neither of those has to import the other just for a constant or a
// type, which would make the two modules circular.

export const IMPROVE_MARKER = 'FRIDAY_TASK_DRAFT';
export const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
export const MAX_DRAFT_CHARS = 8_000;
export const MAX_TITLE_CHARS = 200;
// One line of reasoning for the effort level, shown beside the chip on the form.
export const MAX_EFFORT_REASON_CHARS = 200;
export const MAX_DESCRIPTION_CHARS = 20_000;
// A redraft note, not a ticket field - long enough for a real request, short
// enough that it stays a note rather than a second description.
export const MAX_FEEDBACK_CHARS = 4_000;
// Anything above this and a human has stopped reviewing drafts and started a queue.
export const MAX_RUNNING_DRAFTS = 5;

export interface DraftInput {
  title?: unknown;
  description?: unknown;
  priority?: unknown;
  workflow_id?: unknown;
  // Accept an array (multi-repo) or a legacy scalar for backward compat.
  repo_ids?: unknown;
  repo_id?: unknown;
  label_ids?: unknown;
  effort_level?: unknown;
  effort_reason?: unknown;
  // Auto mode: the agent writes the whole ticket rather than rewriting a form the
  // human already filled in. It only picks the wording the board and form show.
  from_scratch?: unknown;
  // "Redraft" on an already-drafted ticket: what the human wants different this
  // time, kept separate from the draft fields themselves since it is an
  // instruction for the rewrite, not part of the ticket it produces.
  feedback?: unknown;
}

export interface Draft {
  title: string;
  description: string;
  priority: string;
  workflow_id: number | null;
  repo_ids: number[];
  label_ids: number[];
  // How much thinking the ticket is worth, and the one line the drafter gave
  // for it. A form that has never been through the drafter carries standard and
  // an empty reason, which is exactly what a task with no proposal should be.
  effort_level: EffortLevel;
  effort_reason: string;
}

export type DraftRow = TaskDraftRow;
