// The four stage presets a workflow's `extends` can name
// (docs/workflow-simplification-plan.md, Phase 3, "Presets"). Each preset is a
// full StageDef minus `id` and `title`; a stage that names one in the YAML gets
// the preset's fields, its own keys overriding the preset's key by key, and its
// own `prompt` appended after the preset's rather than replacing it - the
// preset carries the mechanics, the stage carries the intent.
//
// Only `import type` reaches back into workflow-schema.ts here: that module
// resolves `extends` (see resolveStageExtends below, called from
// normalizeWorkflow) before it ever builds the zod schema, so this module must
// finish evaluating on its own, with no runtime dependency on workflow-schema.ts's
// own top-level constants. Importing READONLY_TOOLS et al. as values would
// create exactly the load-order cycle that guards against.
import type { CheckDef, JudgeDef, PermissionMode, StageDef } from '../workflow-schema.js';

// Mirrors workflow-schema.ts's own DEFAULT_TOOLS/READONLY_TOOLS, duplicated
// rather than imported for the reason above. Both are short and rarely change;
// workflow-schema.test.ts's preset tests catch the two ever drifting apart.
const READONLY_TOOLS = ['Read', 'Glob', 'Grep', 'Bash'];
const DEFAULT_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'];
const DEFAULT_PERMISSION: PermissionMode = 'default';
const ACCEPT_EDITS: PermissionMode = 'acceptEdits';

const PLAN_PROMPT = [
  'Study the repository and produce a concise, decision-ready plan for the task. Do not modify any',
  'files in this stage.',
  '',
  'Begin your reply with a fenced ```overview code block a non-technical reviewer can approve from',
  'without reading the rest, with these lines, each one to two plain-language sentences:',
  '',
  '"Headline:", "Goal:", "Changes:" (the areas or files touched, not a step-by-step list),',
  '"Decisions:", "Risks:", "Checks:", and "Effort:" ("light", "standard", or "deep", with a short',
  'reason).',
  '',
  'Then write the full plan as normal.',
  '',
  'Your FRIDAY_STAGE_RESULT summary must contain the essence of the plan, since a human approves',
  'from it.',
].join('\n');

const IMPLEMENT_PROMPT = [
  'Implement the approved plan cleanly. Keep the change minimal, match the existing code style, and',
  'add or update tests so the new behavior is covered.',
  '',
  "This stage's check runs typecheck and the full test suite for you, and its output becomes your",
  'next brief if anything is red, so do not spend turns re-running the suite by hand. An independent',
  'judge also reviews the finished work once the check is green; if either sends findings back, fix',
  'the root cause of each one rather than arguing the point.',
].join('\n');

const IMPLEMENT_JUDGE_PROMPT = [
  'Verify the implementation against the task and the plan. Read the diff against the base branch',
  'and hunt for real defects: wrong behavior, missed requirements, unhandled edge cases, security or',
  'data-loss risks, and leftover debug code.',
  '',
  'Report "pass" when the implementation is sound.',
].join('\n');

const VERIFY_PROMPT = "Verify this task's user-visible behaviour with one flow, and attach it as evidence.";

const INVESTIGATE_PROMPT = [
  'Answer the question in this ticket by reading the code. Change nothing: no edits, no commits, no',
  'new files. Bash is for looking (git log, grep, a read-only command), never for modifying the repo.',
  '',
  'Work from evidence, not from what the code ought to look like. Your summary is the deliverable:',
  'state the answer plainly, cite files and line ranges so somebody can check you, and say what you',
  'would do about it.',
].join('\n');

const IMPLEMENT_CHECK: CheckDef = {
  command: 'npm run typecheck && npm test',
  judge: {
    model: 'sonnet',
    prompt: IMPLEMENT_JUDGE_PROMPT,
    allowedTools: READONLY_TOOLS,
    maxTurns: 40,
    timeoutMin: 20,
  } satisfies JudgeDef,
  rounds: 5,
  onExhausted: 'continue',
  escalate: { effort: 'xhigh' },
};

export const STAGE_PRESET_NAMES = ['plan', 'implement', 'verify', 'investigate'] as const;
export type StagePresetName = (typeof STAGE_PRESET_NAMES)[number];

// A preset is a full StageDef minus id and title - see stagePresets.test.ts,
// which checks each one validates as a complete stage once those two are added.
export const STAGE_PRESETS: Record<StagePresetName, Omit<StageDef, 'id' | 'title'>> = {
  plan: {
    model: 'sonnet',
    rung: 'think',
    permissionMode: DEFAULT_PERMISSION,
    allowedTools: READONLY_TOOLS,
    gate: 'human',
    retry: 0,
    maxTurns: 40,
    timeoutMin: 25,
    scope: 'auto',
    prompt: PLAN_PROMPT,
  },
  implement: {
    model: 'sonnet',
    rung: 'build',
    permissionMode: ACCEPT_EDITS,
    allowedTools: DEFAULT_TOOLS,
    gate: 'auto',
    retry: 1,
    maxTurns: 100,
    timeoutMin: 30,
    prompt: IMPLEMENT_PROMPT,
    check: IMPLEMENT_CHECK,
  },
  verify: {
    model: 'sonnet',
    rung: 'build',
    app: true,
    permissionMode: ACCEPT_EDITS,
    allowedTools: DEFAULT_TOOLS,
    gate: 'auto',
    retry: 0,
    maxTurns: 60,
    timeoutMin: 20,
    continueSession: true,
    memory: { categories: [] },
    prompt: VERIFY_PROMPT,
  },
  investigate: {
    model: 'sonnet',
    rung: 'think',
    permissionMode: DEFAULT_PERMISSION,
    allowedTools: READONLY_TOOLS,
    gate: 'auto',
    retry: 0,
    maxTurns: 60,
    timeoutMin: 25,
    prompt: INVESTIGATE_PROMPT,
  },
};

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

// String() over a field of unknown shape - mirrors workflow-schema.ts's own
// `text` helper (kept separate rather than imported, per this module's header
// comment: no runtime dependency on workflow-schema.ts).
const text = (v: unknown): string => String(v);

// Resolves one raw stage node's `extends`, before it reaches workflow-schema.ts's
// zod pipeline. A node with no `extends` (or a non-object node, left for the
// schema itself to reject) passes through untouched. An unknown preset name
// throws, naming it, so the caller can attach which stage that was to the
// message - see resolveWorkflowExtends in workflow-schema.ts, the one caller.
// The merged object still carries the raw `extends` key afterwards; the schema
// below never declares that field, so an unrecognized key is simply dropped
// the way any other extra YAML key already is.
export function resolveStageExtends(raw: unknown): unknown {
  if (!isRecord(raw) || raw.extends == null) return raw;
  const name = text(raw.extends).trim();
  const preset = (STAGE_PRESET_NAMES as readonly string[]).includes(name)
    ? STAGE_PRESETS[name as StagePresetName]
    : undefined;
  if (!preset) throw new Error(`unknown preset "${name}"`);
  const ownPromptText = raw.prompt == null ? '' : text(raw.prompt).trim();
  return {
    ...preset,
    ...raw,
    prompt: ownPromptText ? `${preset.prompt}\n\n${ownPromptText}` : preset.prompt,
  };
}
