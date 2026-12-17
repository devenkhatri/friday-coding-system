import { many } from '../db.js';
import type { AttachmentRow, TaskRow } from '../db/rows.js';
import { truncate, parseMarker, asRecord, str } from '../util.js';
import type { RunRow } from './runner/state.js';
import { getStages } from './runner/state.js';
import { contextBlocks } from './runner/prompts.js';
import { judgeDiffBlock } from './runner/checks.js';
import { MARKER } from './runner/counterCall.js';
import * as evidence from './evidence.js';
import type { TaskPr } from './repos.js';

// counter_merge's prompt and how its verdict is read (docs/autopilot-plan.md,
// Chunk C). The voice, the read-only session and the FRIDAY_DECISION marker are
// the counter agent's own (runner/counterCall.ts); what is asked here is
// narrower: merge this finished task's pull request, or leave it in Review.

export interface MergeVerdict {
  verdict: 'merge' | 'park';
  reasoning: string;
}

export interface MergeContext {
  task: TaskRow;
  prs: TaskPr[];
  // The task's latest run per pull request, in the same order.
  runs: RunRow[];
  // Set when a conflict was resolved and pushed since the first look: the agent
  // decides again on the resolved result.
  resolvedConflict: boolean;
}

function evidenceBlock(taskId: number): string {
  const sets = evidence.listSets(taskId).slice(0, 8);
  const files = many<Pick<AttachmentRow, 'filename' | 'title'>>(
    `SELECT filename, title FROM attachments WHERE owner_kind = 'task' AND owner_id = ? AND kind = 'evidence' ORDER BY id DESC LIMIT 20`,
    taskId,
  );
  const lines = ['## Evidence attached to the task'];
  for (const s of sets) {
    lines.push(
      `- Recording "${s.flow || s.stage_id}" (${s.status}, ${s.steps.length} step${s.steps.length === 1 ? '' : 's'})${s.summary ? `: ${truncate(s.summary, 300)}` : ''}`,
    );
  }
  if (files.length) lines.push(`Files: ${files.map(f => f.title || f.filename).join(', ')}`);
  return lines.join('\n');
}

function runBlock(run: RunRow, pr: TaskPr): string {
  const stages = getStages(run);
  const lines = [
    `## Pull request ${pr.pr_url} (repository "${pr.repo_name}", branch ${run.branch} into ${run.base_branch ?? 'the base branch'})`,
    run.diff_stat ? `Diff stat: ${run.diff_stat}` : '',
  ];
  for (const s of stages) {
    if (s.summary) lines.push(`- ${s.title}: ${truncate(s.summary, 400)}`);
    for (const r of s.rounds ?? []) {
      lines.push(`  - ${s.title} ${r.kind} check, round ${r.round}: ${r.verdict}. ${truncate(r.summary, 300)}`);
    }
  }
  return lines.filter(Boolean).join('\n');
}

export async function mergePrompt(ctx: MergeContext): Promise<string> {
  const first = ctx.runs[0];
  const stages = getStages(first);
  const last = stages.at(-1);
  const blocks: string[] = [];
  for (let i = 0; i < ctx.prs.length; i++) {
    blocks.push(runBlock(ctx.runs[i], ctx.prs[i]));
    blocks.push(await judgeDiffBlock(ctx.runs[i]));
  }
  return [
    `You are Friday's counter agent, deciding in a person's place whether a finished task's pull request is merged. Auto-merge is on for this project: nobody will look at this before it lands unless you leave it in Review. The merge cannot be taken back, so a rubber stamp is the worst answer you can give. The pull request stays on GitHub as the record of what landed.`,
    ...contextBlocks(first, stages, first.branch, last?.id ?? '', {
      texts: [ctx.task.title, ctx.task.description],
      skipLessons: true,
    }),
    ctx.resolvedConflict
      ? `## A conflict was resolved\nWhen merging was attempted the branch conflicted with the base branch. It was reconciled and pushed, and the diff below is the resolved result. Decide again on it; look closely at what the resolution kept and dropped.`
      : '',
    ...blocks,
    evidenceBlock(ctx.task.id),
    [
      '## What you are deciding',
      "The mechanical conditions are already met: the last stage's check passed, evidence is attached, and the pull request can be merged. What is left is judgement: does the diff do what the ticket and the plan asked, does the evidence actually show it, and is there any reason a person should look first?",
      'Your verdicts: "merge" (the pull request is merged now, with the project\'s merge method, into its base branch) or "park" (the task stays in Review for a person; say what they need to settle). You may not ask for changes and you may not edit anything.',
      'Never edit a file. Read the worktree read-only, run read-only commands if they help, and decide. Park whenever the diff touches something the ticket does not cover, the evidence does not show the change working, or you are unsure.',
    ].join('\n'),
    [
      '## Protocol (mandatory)',
      'END your final reply with a single line of raw JSON, no code fence:',
      `${MARKER} {"verdict":"merge" or "park","reasoning":"two to four sentences a person reads afterwards: what you checked and why this is the right call"}`,
    ].join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n');
}

// Anything but a clear "merge" reads as a park, so a wrong-shaped answer never
// merges anything by accident.
export function parseMergeVerdict(text: string): MergeVerdict {
  const m = asRecord(parseMarker(text, MARKER));
  const verdict = str(m.verdict).trim().toLowerCase();
  const reasoning = truncate(str(m.reasoning).trim(), 2_000);
  if (verdict === 'merge') return { verdict: 'merge', reasoning: reasoning || '(no reasoning given)' };
  if (verdict === 'park') return { verdict: 'park', reasoning: reasoning || 'Left for a person.' };
  return {
    verdict: 'park',
    reasoning: [
      reasoning,
      verdict
        ? `The counter agent answered "${verdict}", which it may not decide here, so the task is left in Review for a person.`
        : 'The counter agent gave no verdict, so the task is left in Review for a person.',
    ]
      .filter(Boolean)
      .join(' '),
  };
}
