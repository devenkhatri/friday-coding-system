import { parseMarker } from '../util.js';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

// The FRIDAY_PLAN_QUESTIONS marker and its clamping parser, shared by the
// whiteboard (services/planMode.ts) and the workflow "plan" stage
// (services/runner.ts). Both put an agent in the same position: it has done the
// thinking and made the calls it can, and is left with a short list of forks
// only a human can settle - each with the agent's own recommendation, so picking
// the recommendation is a single click and answering something else is just as
// easy.

// One question, with the answers the agent thinks are plausible and the one it
// recommends (an index into options, null when it has no preference). The
// question text is a short restatement, so options can be labelled without the
// reader having to parse the prose that asked it.
export interface PlanQuestion {
  question: string;
  options: string[];
  recommended: number | null;
  why: string;
}

export const QUESTIONS_MARKER = 'FRIDAY_PLAN_QUESTIONS';
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 5;
export const MAX_QUESTIONS = 6;
export const MAX_QUESTION_CHARS = 200;
export const MAX_OPTION_CHARS = 120;
export const MAX_WHY_CHARS = 240;

// Everything the reader would have to trust the agent's JSON for is clamped
// here: a question with too few options is not offerable, so it is dropped
// rather than shown broken.
export function parseQuestions(text: string | undefined): PlanQuestion[] {
  const parsed = parseMarker(text, QUESTIONS_MARKER) as { questions?: unknown } | null;
  const rows = Array.isArray(parsed?.questions) ? parsed.questions : [];
  return rows
    .map((raw: unknown) => {
      const r = isRecord(raw) ? raw : {};
      const rawOptions: string[] = (Array.isArray(r.options) ? r.options : []).map((o: unknown) =>
        (typeof o === 'string' ? o : '').trim().slice(0, MAX_OPTION_CHARS),
      );
      // Duplicates are indistinguishable once they are chips, and an empty one is
      // an unlabelled button. The recommended index follows its option through
      // the dedup so it still points at the same answer.
      const recommendedText =
        typeof r.recommended === 'number' && Number.isInteger(r.recommended) ? rawOptions[r.recommended] : undefined;
      const options = rawOptions.filter((o, i, all) => o && all.indexOf(o) === i).slice(0, MAX_OPTIONS);
      const recommended = recommendedText ? options.indexOf(recommendedText) : -1;
      return {
        question: (typeof r.question === 'string' ? r.question : '').trim().slice(0, MAX_QUESTION_CHARS),
        options,
        recommended: recommended >= 0 ? recommended : null,
        why: (typeof r.why === 'string' ? r.why : '').trim().slice(0, MAX_WHY_CHARS),
      };
    })
    .filter(q => q.question && q.options.length >= MIN_OPTIONS)
    .slice(0, MAX_QUESTIONS);
}

// Appended to a stage prompt so a plan-producing agent asks inline instead of
// deciding unilaterally on something that is genuinely the human's call.
export function questionsPromptBlock(): string {
  return [
    '## Open questions (optional)',
    'If, while producing this plan, you hit a genuine fork only a human can settle - scope, priorities,',
    'taste, or anything you cannot decide from the repo - do not decide it unilaterally. Ask instead.',
    `End your reply with a single line, raw JSON, no code fence: ${QUESTIONS_MARKER} {"questions":[{"question":"...","options":["...","..."],"recommended":0,"why":"..."}]}`,
    `- question: the fork restated in one short line, under ${MAX_QUESTION_CHARS} characters.`,
    `- options: ${MIN_OPTIONS} to ${MAX_OPTIONS} answers a human could pick as-is, each a few words.`,
    '- recommended: the 0-based index of the option you recommend. Always give one; "it depends" is not an answer.',
    `- why: one short sentence on why you recommend it, under ${MAX_WHY_CHARS} characters.`,
    `- At most ${MAX_QUESTIONS} questions, and an empty list (or no line at all) is fine when the plan leaves nothing genuinely open.`,
    '- Never ask something you could resolve yourself by reading the repo.',
  ].join('\n');
}

// Folds a human's (or an auto-approval's) picks into the plan document itself,
// as a section a later stage reads along with the rest of the plan - not a
// side-channel the implementer would have to know to go looking for. Idempotent:
// re-folding (the human changing their mind, or a second auto-approve pass)
// replaces the previous block instead of stacking another one underneath.
const FOLD_START = '<!-- FRIDAY_PLAN_ANSWERS -->';

export function foldAnswers(planText: string, resolved: { question: string; answer: string }[]): string {
  const base = planText.split(FOLD_START)[0].trimEnd();
  if (!resolved.length) return base;
  const block = [
    FOLD_START,
    '',
    '## Open questions, resolved',
    ...resolved.map(r => `- **${r.question}** ${r.answer}`),
  ].join('\n');
  return base ? `${base}\n\n${block}` : block;
}
