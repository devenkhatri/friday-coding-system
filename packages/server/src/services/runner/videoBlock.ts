import fs from 'node:fs';
import path from 'node:path';
import { one } from '../../db.js';
import type { QuestionRow } from '../../db/rows.js';
import * as docs from '../docs.js';
import type { WorkflowDef } from '../../workflow-schema.js';
import { targetOf } from '../workflowTarget.js';
import type { RunRow } from './state.js';
import { providersBlock } from './providersBlock.js';
import { VIDEO_KIT_DIR } from './videoWorkspace.js';

// The prompt sections every stage of a video run gets - worker, judge and
// counter agent alike, through prompts.ts's contextBlocks (docs/video-plan.md,
// Sub-project 2, "The workflow"): the brand kit, what can be generated, and
// the storyboard a person approved. Split out of prompts.ts, which is past the
// house line limit, in the pattern of codeMapBlock.ts.

const NO_KIT = [
  '## Brand kit',
  'This project has no brand kit yet: no notes and no files. The theme is neutral. Say so in the',
  'storyboard overview, and ask a FRIDAY_QUESTION rather than invent a logo, a font or a colour.',
].join('\n');

// The kit as staged into this run's worktree by videoWorkspace.ts, named from
// the same layout without copying it again; a preview names every file.
function brandSection(run: RunRow, preview: boolean): string {
  const layout = docs.brandKitLayout(run.project_id, path.join(run.worktree, VIDEO_KIT_DIR));
  const lines = layout.filter(f => preview || fs.existsSync(f.dest)).map(f => f.line);
  const notesDoc = docs.brandNotes(run.project_id);
  let notes = '';
  if (notesDoc) {
    try {
      notes = docs.readBytes(notesDoc).toString('utf8');
    } catch {
      /* a missing blob reads as no notes; the files still go in */
    }
  }
  return docs.brandPromptSection(lines, notes) || NO_KIT;
}

// The storyboard as the person approved it (the plan gate's full text, with
// its inline answers folded in) - the stage summary later stages otherwise get
// is cut to 1,500 characters, and a storyboard is a scene-by-scene contract.
// The latest approval on the task, so a follow-up run reads it too.
function approvedStoryboard(taskId: number): string {
  const q = one<Pick<QuestionRow, 'full_text'>>(
    `SELECT full_text FROM questions
       WHERE task_id = ? AND stage_id = 'plan' AND kind = 'gate' AND answer LIKE 'Approve%' AND full_text IS NOT NULL
       ORDER BY id DESC LIMIT 1`,
    taskId,
  );
  const text = q?.full_text?.trim();
  return text ? `## Approved storyboard\n${text}` : '';
}

// What Friday shows for a cut: the render's manifest in out/, and nothing else.
// Without this a request for another format was rendered into a subfolder and
// never reached the evidence tab.
const CUT_OUTPUT = [
  '## The cut',
  'Friday shows the cut that is in out/ when you finish, and only that one. Render the cut the person asked',
  'for last, into out/ itself: npm run render -- --format 9:16 (or 1:1) for another format, --cut <file> for a',
  'variant. Never render into another folder. A cut it replaces is already kept as its own evidence set.',
].join('\n');

export function videoBlock(run: RunRow, wf: WorkflowDef | null, stageId: string, preview = false): string {
  if (targetOf(wf) !== 'video') return '';
  return [
    brandSection(run, preview),
    providersBlock(run),
    stageId === 'plan' ? '' : CUT_OUTPUT,
    stageId === 'plan' ? '' : approvedStoryboard(run.task_id),
  ]
    .filter(Boolean)
    .join('\n\n');
}
