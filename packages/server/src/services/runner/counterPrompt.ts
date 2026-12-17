import { parseJson } from '../../db.js';
import type { QuestionRow } from '../../db/rows.js';
import type { DecisionKind, DecisionVerdict } from '@friday/shared';
import type { WorkflowDef } from '../../workflow-schema.js';
import { truncate, parseMarker, asRecord, str } from '../../util.js';
import { getStages, type RunRow } from './state.js';
import { contextBlocks } from './prompts.js';
import { judgeDiffBlock } from './checks.js';
import { MARKER } from './counterCall.js';

// The counter agent's prompts and how its verdicts are read, for the three
// checkpoints a run parks on (gate, question, check). Split out of autopilot.ts,
// which keeps the dispatch, the decisions rows and the recovery.

const STEER_VERDICTS: DecisionVerdict[] = ['reject', 'guide'];

// What the agent is asked, per kind of checkpoint: the question as the person
// would have read it, the verdicts open to it, and how each one is written back.
function askBlock(q: QuestionRow, kind: DecisionKind, steersLeft: number): string {
  const options = parseJson<string[]>(q.options, []);
  const steer =
    steersLeft > 0
      ? `You may send this stage back ${steersLeft} more time${steersLeft === 1 ? '' : 's'} before you have to park it for a person.`
      : 'This stage has already been sent back as often as Autopilot allows: you may no longer send it back. Approve it if it is sound, otherwise park it for a person.';
  if (kind === 'gate') {
    return [
      '## What you are deciding',
      `A stage of this run has finished and its result waits for confirmation before the next stage starts. The person would have been asked: ${q.question}`,
      q.full_text ? `The stage's full output is under "The stage's output" below.` : '',
      'Your verdicts: "approve" (the next stage starts), "reject" (the worker resumes with your "answer" as the changes it must make; be concrete: what is wrong and what it should be), or "park".',
      steer,
    ]
      .filter(Boolean)
      .join('\n');
  }
  if (kind === 'question') {
    return [
      '## What you are deciding',
      `The worker stopped mid-stage to ask the person a question: ${q.question}`,
      options.length ? `The options it offered: ${options.map(o => `"${o}"`).join(', ')}.` : '',
      q.context ? `Why it asked: ${q.context}` : '',
      'Your verdicts: "answer" (your "answer" is given to the worker verbatim, as the person would have written it; pick one of the offered options when one fits, or answer in your own words) or "park".',
    ]
      .filter(Boolean)
      .join('\n');
  }
  return [
    '## What you are deciding',
    `An independent check of this stage's work did not pass, or its judge raised a choice the task does not settle. The person would have been asked: ${q.question}`,
    q.full_text ? `The check's full account is under "The stage's output" below.` : '',
    'Your verdicts: "guide" (the worker resumes with your "answer" as the guidance it must apply, or as the decision it asked for; be concrete) or "park". You may not accept the work as it stands and you may not stop the run: those are a person\'s calls.',
    steer,
  ]
    .filter(Boolean)
    .join('\n');
}

export async function counterPrompt(
  run: RunRow,
  q: QuestionRow,
  kind: DecisionKind,
  steersLeft: number,
): Promise<string> {
  const wf = parseJson<WorkflowDef | null>(run.workflow_def, null);
  const stage = wf?.stages.find(s => s.id === q.stage_id) ?? null;
  const stages = getStages(run);
  const summary = stages.find(s => s.id === q.stage_id)?.summary ?? '';
  return [
    `You are Friday's counter agent, deciding in a person's place. This task runs on Autopilot: every hand-off a person would normally confirm on it is yours to confirm instead, and you are the reason "no hands on the wheel" is safe. Stage "${stage?.title ?? q.stage_id}" of workflow "${wf?.name ?? run.workflow_name}" is waiting on you.`,
    ...contextBlocks(run, stages, run.branch, q.stage_id, {
      texts: [stage?.prompt ?? '', q.question, q.full_text ?? ''],
      skipLessons: true,
    }),
    stage ? `## What the worker was asked to do\n${stage.prompt}` : '',
    `## What the worker reports\n${summary || '(no summary)'}`,
    q.full_text ? `## The stage's output\n${truncate(q.full_text, 40_000)}` : '',
    await judgeDiffBlock(run),
    askBlock(q, kind, steersLeft),
    [
      '## How to decide',
      'You are the person who would have decided this, with their standards: read the ticket, the plan, the output and the diff, and look for the reason not to approve before you approve. A rubber stamp is worse than no gate.',
      "Decide yourself whenever the ticket, the plan, the code or the team's notes settle the question. Park only when they do not and the wrong call would be hard to undo - which of two behaviours to keep, a scope question the ticket leaves open, a risky or irreversible trade-off - and say in the reasoning what a person needs to settle. Never park to avoid deciding something the ticket already answers.",
      'Never edit a file. Read the worktree read-only, run read-only commands if they help, and decide.',
      'Prefer deciding as the ticket most plausibly means; a decision with a plain reason a person can check afterwards beats a park they have to wake up for.',
    ].join('\n'),
    [
      '## Protocol (mandatory)',
      'END your final reply with a single line of raw JSON, no code fence:',
      `${MARKER} {"verdict":"<one of the verdicts open to you>","reasoning":"two to four sentences a person reads afterwards: what you checked and why this is the right call","answer":"the text written back as the answer, when the verdict needs one (a rejection's brief, an answer, guidance); leave it empty otherwise"}`,
    ].join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n');
}

export interface Verdict {
  verdict: Exclude<DecisionVerdict, 'pending'>;
  reasoning: string;
  answer: string;
}

// What the marker said, narrowed to the verdicts this kind of checkpoint
// allows; anything else - no marker, a verdict the agent may not use here, a
// steer without a brief - reads as park with the reason, so a wrong-shaped
// answer never approves or stops anything by accident.
export function parseVerdict(text: string, kind: DecisionKind, steersLeft: number): Verdict {
  const m = asRecord(parseMarker(text, MARKER));
  const verdict = str(m.verdict).trim().toLowerCase();
  const reasoning = truncate(str(m.reasoning).trim(), 2_000);
  const answer = truncate(str(m.answer).trim(), 6_000);
  const park = (why: string): Verdict => ({
    verdict: 'park',
    reasoning: [reasoning, why].filter(Boolean).join(' '),
    answer: '',
  });
  if (!verdict) return park('The counter agent gave no verdict, so the question is left for a person.');
  if (verdict === 'park') return { verdict: 'park', reasoning: reasoning || 'Left for a person.', answer: '' };
  const allowed: Record<DecisionKind, DecisionVerdict[]> = {
    gate: ['approve', 'reject'],
    question: ['answer'],
    check: ['guide'],
    // A merge is decided by services/autoMerge.ts, never through a question.
    merge: [],
    // Proposed tasks are decided by services/proposalCounter.ts, never here.
    proposal: [],
  };
  if (!allowed[kind].includes(verdict as DecisionVerdict)) {
    return park(
      `The counter agent answered "${verdict}", which it may not decide here, so the question is left for a person.`,
    );
  }
  const v = verdict as Exclude<DecisionVerdict, 'pending' | 'park'>;
  if (v !== 'approve' && !answer)
    return park('The counter agent gave no text to write back, so the question is left for a person.');
  if (STEER_VERDICTS.includes(v) && steersLeft <= 0) {
    return park(
      'Autopilot has already sent this stage back as often as it allows, so the question is left for a person.',
    );
  }
  return { verdict: v, reasoning: reasoning || '(no reasoning given)', answer };
}

// How a verdict is written as the question's answer, in the same words the
// buttons a person presses would have sent, so answers.ts takes the same branch.
export function answerTextFor(kind: DecisionKind, q: QuestionRow, v: Verdict): string {
  if (kind === 'gate')
    return v.verdict === 'approve' ? 'Approve and continue' : `Request changes (add a note)\nNote: ${v.answer}`;
  if (kind === 'question') return v.answer;
  const options = parseJson<string[]>(q.options, []);
  const lead = options.find(o => /^decide/i.test(o)) ? 'Decide (add a note)' : 'Give guidance (add a note)';
  return `${lead}\nNote: ${v.answer}`;
}
