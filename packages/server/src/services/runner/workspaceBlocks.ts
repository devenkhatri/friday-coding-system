import fs from 'node:fs';
import { many } from '../../db.js';
import * as docs from '../docs.js';
import * as repoContext from '../repoContext.js';
import { getStages, type RunRow } from './state.js';
import type { Workspace } from './workspace.js';

// The two prompt sections specific to a project-scope stage
// (docs/product-tasks-plan.md, Phase 2c), split out of prompts.ts to keep that
// file under the ~400-line house limit: the workspace block that replaces the
// "own worktree" working rule for such a stage, and the reports block every
// stage of the task - project-scope or repo-scope - gets so it can read what an
// earlier project-scope stage already worked out.

// The working rules for a project-scope stage: instead of "you are inside a
// dedicated git worktree", the stage is told about every repository in its
// task workspace at once - where its worktree is, what branch it is on, and
// what it offers - and the rules that keep it from wandering outside those
// worktrees or committing anything. `stageId` names the report file this
// stage's own instructions point it at.
export function workspaceRulesBlock(layout: Workspace, stageId: string): string {
  const repoLines = layout.repos.map(r => {
    const role = r.role ?? 'role not set';
    return r.worktree
      ? `- ${r.name} (${role}): worktree at ${r.worktree}, branch "${r.branch}"`
      : `- ${r.name} (${role}): a reference repository, read-only at ${r.path}`;
  });
  // Unlike the sibling block a repo-scope run gets (syncedReposBlock in
  // prompts.ts), a project-scope stage's whole job is to work across
  // repositories, so every repository's manifest is in scope - not just the
  // ones the task already links or names.
  const manifestSections = layout.repos
    .map(r => {
      const manifest = repoContext.getRow(r.repo_id)?.manifest?.trim();
      return manifest ? `### What ${r.name} offers\n${manifest}` : '';
    })
    .filter(Boolean);
  return [
    '## Working rules',
    `- You are working across every repository of this project in one workspace at ${layout.dir}.`,
    ...repoLines,
    ...manifestSections,
    '- Write only inside the worktrees listed above; Friday blocks writes anywhere else.',
    '- Commit nothing.',
    '- Follow the memory notes and the lessons below unless they are clearly inapplicable.',
    '- End with FRIDAY_STAGE_RESULT; for this stage it may also carry "repos": ["<repository name>", ...] naming ' +
      'the repositories that need changes for this task - or, when the change is too large for one ticket, ' +
      '"subtasks": [{"title": ..., "description": ..., "depends_on": [row indexes]}] - Friday files them under ' +
      'this ticket as its subtasks and stops here. A longer report belongs in the file ' +
      `.friday/out/${stageId}.md at the workspace root, which Friday saves as a document on the ticket.`,
  ].join('\n');
}

// Physically stages one report doc into dir, the same way docs.stage() stages
// an @doc: reference: a missing blob is simply not mentioned, never a reason to
// fail the stage. Returns the destination path (real or, in preview, only
// computed) so the caller can name it after the stage that produced it rather
// than the doc's own slug or description, which is what docs.describeLine gives.
function stageReportDoc(doc: docs.Doc, dir: string, preview: boolean): string | null {
  const dest = docs.stagedPath(doc, dir);
  if (preview) return dest;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(dest, docs.readBytes(doc));
    return dest;
  } catch {
    return null;
  }
}

// Every report a project-scope stage of this task has already produced, for
// every stage of the task - the project-scope run that wrote it, a later
// project-scope stage of the same run, or a repository-scope run fanned out
// from it. docs.ts has no task-shaped link from a doc back to the task it came
// from; the state each project-scope stage recorded its own report_doc_id on
// (set by stage.ts once the stage's report file is imported) is the only place
// that link lives, so this is the one place that walks it.
export function taskReportsBlock(run: RunRow, docsDir: string, preview: boolean): string {
  const projectRuns = many<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND scope = 'project'`, run.task_id);
  const lines: string[] = [];
  for (const r of projectRuns) {
    for (const stage of getStages(r)) {
      if (!stage.report_doc_id) continue;
      const doc = docs.get(stage.report_doc_id);
      if (!doc) continue;
      const dest = stageReportDoc(doc, docsDir, preview);
      if (dest) lines.push(`- ${stage.title}: ${dest}`);
    }
  }
  if (!lines.length) return '';
  return [
    "## Reports from this task's project stages",
    'Open these with the Read tool for the full report behind the summaries above.',
    ...lines,
  ].join('\n');
}
