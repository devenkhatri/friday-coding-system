import yaml from 'js-yaml';
import { z } from 'zod';
import { errorMessage } from './util.js';
// Only the vocabulary check, from the dependency-free leaf module: this file
// must stay importable by services without pulling in db access at module
// load, and services/learning/categories.ts imports db.js.
import { isCategory } from './services/learning/types.js';
import type { LessonCategory } from './services/learning/types.js';
// Types and vocabularies only, from the shared package - no db access either.
import { RUNGS, type Gate, type RungName, type WorkflowTarget } from '@friday/shared';
// The four stage presets `extends` can name. stagePresets.ts only imports
// *types* back from this module (see its own header comment), so this stays a
// one-way, non-circular dependency at runtime.
import { resolveStageExtends } from './services/stagePresets.js';

// The workflow definition format. This is Friday's central abstraction and also
// the marketplace interchange format (serialized as YAML).

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';

// An independent reviewer of a finished stage. It runs in a fresh session with
// read-only tools and sees only the diff, the task, and the plan - never the
// worker's reasoning - so it cannot be talked into agreeing.
export interface JudgeDef {
  model: string;
  prompt: string;
  allowedTools: string[];
  maxTurns: number;
  timeoutMin: number;
}

// What a stage must pass before it counts as done. The command runs first and
// costs no tokens; the judge only ever sees a green build. A rejection sends its
// findings back to the worker as the next brief, up to `rounds` times.
// The escalation ladder: from the second round on, the worker comes back on a
// stronger model, or thinks harder, or both. Absent means the same worker
// tries again with the findings.
export interface Escalation {
  model?: string;
  effort?: string;
}

export interface CheckDef {
  command?: string;
  judge?: JudgeDef;
  rounds: number;
  onExhausted: CheckExhausted;
  escalate?: Escalation;
  // Opt-in, and only ever the literal true - anything else is dropped, the
  // way an unrecognized `onExhausted` falls back to its default. Mirrors
  // packages/shared/src/api.ts's CheckDef.baseline.
  baseline?: true;
}

export type CheckExhausted = 'fail' | 'human' | 'continue';

export interface StageDef {
  id: string;
  title: string;
  model: string;
  permissionMode: PermissionMode;
  allowedTools: string[];
  // Who confirms the hand-off to the next stage: nobody ('auto'), Friday's
  // counter agent ('agent', whatever the task's Autopilot switch says), or a
  // person ('human' - or the counter agent in their place on an Autopilot
  // task). Mirrors packages/shared/src/api.ts's Gate; see
  // services/runner/autopilot.ts.
  gate: Gate;
  retry: number;
  maxTurns: number;
  timeoutMin: number;
  prompt: string;
  // Opt-in. Absent means the stage runs at the CLI's default effort. Set, it is
  // the effort the stage's first worker attempt runs at; a failed check
  // round's own `check.escalate.effort`, when it names one, still wins on the
  // retry (see workerFor in runner/stage.ts).
  effort?: string;
  // Opt-in. The rung of the project's model ladder this stage runs on, in place
  // of naming a model outright. `model` below is still filled in (with the
  // schema's default when the stage named none) so every reader that predates
  // rungs keeps working, but when `rung` is set it is the rung that governs:
  // services/runner/rungs.ts resolves the model and the effort from the
  // project's ladder as the stage starts. The stage's own `effort` still wins
  // over the rung's, and `check.escalate` still wins over both on a retry.
  // Mirrors packages/shared/src/api.ts's StageDef.rung - see
  // docs/workflow-simplification-plan.md, Phase 3.
  rung?: RungName;
  // Opt-in. Absent means the stage is done when its agent says so.
  check?: CheckDef;
  // Opt-in. The stage needs the product running: Friday starts it from the
  // worktree, working out how first if it must, before the stage and
  // hands the agent (and the check command) FRIDAY_APP_URL.
  app?: true;
  // Opt-in. Absent means repo: the stage runs once per repository, in that
  // repository's worktree, exactly as every stage runs today. 'project' runs
  // the stage once for the whole task, in a workspace holding a worktree for
  // every repository in the project. 'auto' defers the choice to the project's
  // repository count: startTaskForRepos (services/runner/lifecycle.ts) resolves
  // it to 'project' when the project has more than one non-reference
  // repository, and drops it otherwise, once, as the run's own copy of the
  // workflow definition is written - every reader downstream of that (checks,
  // finalize, lead, lifecycle, recovery, retarget) only ever sees a plain
  // 'project' or absent and needs no knowledge that 'auto' exists. Mirrors
  // packages/shared/src/api.ts's StageDef.scope.
  scope?: 'project' | 'auto';
  // Opt-in. Absent means false: the stage starts cold, the way every stage
  // always has. When true, the stage's first worker attempt resumes the
  // session of the immediately preceding stage of the same run instead of
  // starting cold, so the worker keeps what it already learned (the files it
  // touched, the reasoning it did) rather than rediscovering it from scratch.
  // Only the stage's very first attempt is eligible - a later retry or a
  // human resume of THIS stage always follows the existing rules (resume this
  // stage's own session, or start over per the escalation ladder). The
  // runner still requires the previous stage to have finished `done` with a
  // session to resume and to have run the same model - a resumed session's
  // later turns run through whichever model this call passes, not the one
  // recorded when the session was created, so a model change is treated the
  // same as a different, incompatible session. No usable previous session
  // (wrong status, no session id, a different model) falls back to a cold
  // start (docs/workflow-speed-plan.md, Phase 3).
  continueSession?: true;
  // Opt-in. Absent means the stage's categories are derived from its id and
  // title (services/learning/categories.ts's stageCategories) - see
  // docs/memory-categories-plan.md, Phase 2.
  memory?: { categories: LessonCategory[] };
}

export interface WorkflowDef {
  name: string;
  description: string;
  // Opt-in. Absent means 'code': the run works in the project's product
  // repositories. 'video' runs in the project's hidden video workspace
  // (services/videoRepo.ts) - see docs/video-plan.md, Sub-project 2. Only
  // 'video' is ever written, so a code workflow round-trips without the key.
  target?: WorkflowTarget;
  stages: StageDef[];
  // `sync` is opt-out: absent (and anything but false) means the runner merges
  // the base branch in after the last stage and before the pull request, and
  // only starts an agent when that merge conflicts or breaks the check - see
  // docs/workflow-simplification-plan.md, Phase 1a. Mirrors
  // packages/shared/src/api.ts's WorkflowDef.finalize; the schema below always
  // fills it in, so every definition this module produces carries it.
  finalize: { commit: boolean; pr: 'auto' | 'skip'; sync?: boolean };
  // `focus`, when present, steers the reflection agent toward these categories.
  reflection: { model: string; focus?: LessonCategory[] } | false;
}

// Resolves every 'auto' stage scope against the project's actual repository
// count, once, as a run's own copy of the workflow definition is written
// (services/runner/lifecycle.ts's startTaskForRepos and
// services/runner/lead.ts's startLeadRun). 'auto' becomes 'project' when the
// project has more than one non-reference repository, and drops to repo scope
// (no `scope` key) otherwise - the same threshold `resolveStartRepos`
// (services/startTask.ts) uses to decide whether an unresolved repo list is
// fine. Everything that reads `run.workflow_def` afterwards - checks, finalize,
// lead, lifecycle, recovery, retarget - only ever sees a plain 'project' or
// absent, and needs no knowledge that 'auto' exists. A workflow with no 'auto'
// stage returns the same object, so callers that do not need a copy can skip
// the check themselves.
export function resolveWorkflowScopes(wf: WorkflowDef, productRepoCount: number): WorkflowDef {
  if (!wf.stages.some(s => s.scope === 'auto')) return wf;
  const resolved: 'project' | undefined = productRepoCount > 1 ? 'project' : undefined;
  return {
    ...wf,
    stages: wf.stages.map(s => {
      if (s.scope !== 'auto') return s;
      const stage = { ...s };
      if (resolved) stage.scope = resolved;
      else delete stage.scope;
      return stage;
    }),
  };
}

// What a picker offers. These are CLI aliases, always the latest of that family;
// a full model id ("claude-opus-5") stays acceptable as free text everywhere a
// model is named.
export const MODELS = ['sonnet', 'haiku', 'opus', 'fable'];
export const TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'WebFetch', 'WebSearch'];
// The Claude CLI's own permission modes, in the order they escalate: read-only,
// edits accepted without asking, plan-only, and no gate at all.
export const PERMISSION_MODES: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];

export const DEFAULT_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'];
export const READONLY_TOOLS = ['Read', 'Glob', 'Grep', 'Bash'];

// How hard the agent thinks per turn, as the CLI's --effort flag takes it. The
// whiteboard's ladder in services/planMode.ts adds guidance text on top of these
// same rungs; chat needs only the vocabulary.
export const EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh', 'max'];
export const DEFAULT_EFFORT = 'medium';

export const CHECK_EXHAUSTED: CheckExhausted[] = ['fail', 'human', 'continue'];
export const MAX_CHECK_ROUNDS = 5;
export const DEFAULT_CHECK_ROUNDS = 2;
// One line, one command: a check is a verdict, not a script. Anything longer
// belongs in a package.json script the command can name.
export const MAX_CHECK_COMMAND_CHARS = 200;

// Defaults make a judge usable the moment the builder switches it on; every
// field stays overridable per stage. The model is filled from the stage, so a
// judge follows the worker's model unless the workflow says otherwise.
export const JUDGE_DEFAULTS: Omit<JudgeDef, 'model'> = {
  allowedTools: READONLY_TOOLS,
  maxTurns: 40,
  timeoutMin: 20,
  prompt: [
    'Review the finished work of this stage against the task and the plan. Read the diff against the base',
    'branch and hunt for real defects: wrong behavior, missed requirements, unhandled edge cases, security or',
    'data-loss risks, and style breaks.',
    'You may run read-only checks (typecheck, lint, the test suite) but you must never edit a file.',
    'Report "fail" only for defects you are confident about, and list each one precisely (file, line, what is',
    'wrong, what it should be) - your findings are handed straight back to the worker as its next brief.',
    'Report "pass" when the work is sound.',
  ].join('\n'),
};

// A tool entry may carry a CLI specifier to narrow it, e.g. "Bash(git *)" or
// "Bash(npm test)"; the base name must still be a known tool.
const validTool = (t: string) => t.length <= 120 && TOOLS.includes(t.split('(')[0]) && /^[A-Za-z]+(\(.*\))?$/.test(t);

// The judge's whole value is an independent read of the finished work; letting
// it edit would make it a second worker.
const stripWriteTools = (tools: string[]) => tools.filter(t => !/^(Edit|Write)\b/.test(t));

// ---------- schema primitives ----------
//
// The definition format is deliberately forgiving. It is hand-edited in the
// workflow builder, written by an agent from a description, and imported from a
// marketplace as YAML, so an absent or odd field takes the documented default
// rather than failing the whole workflow. Only the handful of things a default
// cannot rescue - an unusable stage id, a check that checks nothing - are errors,
// and each says which stage it is about. These primitives are what that
// forgiveness looks like in one place, so no field re-invents it.

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

// String() over a field of unknown shape, the way the hand-written coercions this
// module used to carry did.
const text = (v: unknown): string => String(v);

// The outer shape check, worded per node so the error names what was not an object.
const objectOr = (message: string) =>
  z.unknown().transform((raw, ctx) => {
    if (!isRecord(raw)) {
      ctx.addIssue({ code: 'custom', message });
      return z.NEVER;
    }
    return raw;
  });

const looseText = (dflt: string) =>
  z
    .unknown()
    .optional()
    .transform(v => (v == null ? dflt : text(v)));

const trimmedText = (dflt = '') => looseText(dflt).transform(s => s.trim());

const clampedInt = (min: number, max: number, dflt: number) =>
  z
    .unknown()
    .optional()
    .transform(v => clampInt(v, min, max, dflt));

const oneOf = <T extends string>(values: readonly T[], dflt: T) =>
  z
    .unknown()
    .optional()
    .transform(v => (values.includes(v as T) ? (v as T) : dflt));

// An explicit tool list, or null when the node did not name one and the caller
// should fall back to its own default. A list naming only unknown tools stays
// empty rather than silently becoming the default.
const toolList = z
  .unknown()
  .optional()
  .transform(v => (Array.isArray(v) && v.length ? v.map(String).filter(validTool) : null));

// ---------- judge ----------

const judgeFields = z.object({
  model: z.unknown().optional(),
  prompt: trimmedText(),
  allowedTools: toolList,
  maxTurns: clampedInt(1, 300, JUDGE_DEFAULTS.maxTurns),
  timeoutMin: clampedInt(1, 120, JUDGE_DEFAULTS.timeoutMin),
});

function judgeSchema(stageId: string, stageModel: string): z.ZodType<JudgeDef> {
  return objectOr(`stage "${stageId}": judge is not an object`)
    .pipe(judgeFields)
    .transform(j => ({
      model: j.model == null ? stageModel : text(j.model),
      prompt: j.prompt || JUDGE_DEFAULTS.prompt,
      allowedTools: stripWriteTools(j.allowedTools ?? JUDGE_DEFAULTS.allowedTools),
      maxTurns: j.maxTurns,
      timeoutMin: j.timeoutMin,
    }));
}

// ---------- check ----------

const checkFields = z.object({
  command: trimmedText(),
  judge: z.unknown().optional(),
  rounds: clampedInt(1, MAX_CHECK_ROUNDS, DEFAULT_CHECK_ROUNDS),
  onExhausted: oneOf(CHECK_EXHAUSTED, 'fail'),
  escalate: z.unknown().optional(),
  baseline: z.unknown().optional(),
});

function checkSchema(stageId: string, stageModel: string): z.ZodType<CheckDef> {
  return objectOr(`stage "${stageId}": check is not an object`)
    .pipe(checkFields)
    .transform((c, ctx) => {
      const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
      if (c.command.length > MAX_CHECK_COMMAND_CHARS) {
        fail(`stage "${stageId}": check command is capped at ${MAX_CHECK_COMMAND_CHARS} characters`);
        return z.NEVER;
      }
      if (/[\r\n]/.test(c.command)) {
        fail(`stage "${stageId}": check command must be a single line`);
        return z.NEVER;
      }
      let judge: JudgeDef | undefined;
      if (c.judge != null && c.judge !== false) {
        const parsed = judgeSchema(stageId, stageModel).safeParse(c.judge);
        if (!parsed.success) {
          fail(parsed.error.issues[0].message);
          return z.NEVER;
        }
        judge = parsed.data;
      }
      if (!c.command && !judge) {
        fail(`stage "${stageId}": a check needs a command, a judge, or both`);
        return z.NEVER;
      }
      const check: CheckDef = { rounds: c.rounds, onExhausted: c.onExhausted };
      // Only present keys are serialized, so a command-only check round-trips
      // through YAML without a judge block and vice versa.
      if (c.command) check.command = c.command;
      if (judge) check.judge = judge;
      // Only the literal true is accepted; anything else (a string, a number,
      // false) is silently dropped rather than failing the whole workflow.
      if (c.baseline === true) check.baseline = true;
      if (isRecord(c.escalate)) {
        const e: Escalation = {};
        const model = c.escalate.model == null ? '' : text(c.escalate.model).trim();
        const effort = c.escalate.effort == null ? '' : text(c.escalate.effort).trim();
        if (model && model !== stageModel) e.model = model;
        if (effort) {
          if (!EFFORT_VALUES.includes(effort)) {
            fail(`stage "${stageId}": escalate.effort must be one of ${EFFORT_VALUES.join(', ')}`);
            return z.NEVER;
          }
          e.effort = effort;
        }
        if (Object.keys(e).length) check.escalate = e;
      }
      return check;
    });
}

// ---------- legacy: parallel stages ----------
//
// Friday used to have `kind: parallel` stages: an implementer, a read-only
// verifier watching its work, and a test-writer in its own worktree, all at once.
// Checks replaced them. A saved workflow or a marketplace YAML that still says
// parallel is converted here so nothing has to be edited by hand: the
// implementer becomes the stage, the verifier becomes the judge, the test-writer's
// brief is folded into the stage prompt, and the stage's retry budget becomes the
// check's rounds. The conversion is deliberately lossy in one direction only -
// the result serializes as a plain checked stage.

const LEGACY_ROLE_PROMPTS: Record<string, string> = {
  implementer: [
    'Implement the task on this branch. You own the implementation and you are the single source of',
    'truth for how the feature should behave.',
  ].join('\n'),
  verifier: [
    'Verify the finished work. Read the diff against the base branch, check the code against the task',
    'and the plan, and hunt for real defects: wrong behavior, missed requirements, unhandled edge cases,',
    'security or data-loss risks, and style breaks.',
    'You may run read-only checks (typecheck, lint, the test suite) but you must never edit a file.',
    'Report "fail" only for defects you are confident about, and list each one precisely',
    '(file, line, what is wrong, what it should be). Report "pass" when the implementation is sound.',
  ].join('\n'),
  'test-writer': [
    "Also write the test cases for this task, following the repository's existing test framework,",
    'layout, and naming. Cover the happy path, the edge cases named in the task, and the failure modes',
    'a reviewer would ask about.',
  ].join('\n'),
};

const legacyRolePrompt = (role: Record<string, unknown> | undefined, name: string): string =>
  (role?.prompt == null ? '' : text(role.prompt).trim()) || LEGACY_ROLE_PROMPTS[name];

function convertParallelStage(raw: Record<string, unknown>): Record<string, unknown> {
  const roles: Record<string, unknown>[] = Array.isArray(raw.roles)
    ? raw.roles.filter((r): r is Record<string, unknown> => isRecord(r))
    : [];
  const byRole = (name: string) => roles.find(r => (r.role == null ? '' : text(r.role).trim()) === name);
  const implementer = byRole('implementer') ?? {};
  const verifier = byRole('verifier');
  const testWriter = byRole('test-writer');

  const prompt = [
    raw.prompt == null ? '' : text(raw.prompt).trim(),
    legacyRolePrompt(implementer, 'implementer'),
    testWriter ? legacyRolePrompt(testWriter, 'test-writer') : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const stage: Record<string, unknown> = {
    ...raw,
    prompt,
    model: implementer.model ?? raw.model,
    permissionMode: implementer.permissionMode ?? raw.permissionMode ?? 'acceptEdits',
    allowedTools: implementer.allowedTools ?? raw.allowedTools,
    maxTurns: implementer.maxTurns ?? raw.maxTurns,
    timeoutMin: implementer.timeoutMin ?? raw.timeoutMin,
  };
  delete stage.kind;
  delete stage.roles;
  if (verifier) {
    stage.check = {
      judge: {
        model: verifier.model ?? stage.model,
        prompt: legacyRolePrompt(verifier, 'verifier'),
        allowedTools: verifier.allowedTools,
        maxTurns: verifier.maxTurns,
        timeoutMin: verifier.timeoutMin,
      },
      rounds: clampInt(raw.retry, 0, MAX_CHECK_ROUNDS - 1, 0) + 1,
      onExhausted: 'fail',
    };
  }
  return stage;
}

// ---------- stage ----------

const STAGE_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

const stageFields = z.object({
  id: trimmedText(),
  title: z.unknown().optional(),
  model: looseText('sonnet'),
  permissionMode: oneOf(PERMISSION_MODES, 'acceptEdits'),
  allowedTools: toolList,
  gate: z
    .unknown()
    .optional()
    .transform(v => (v === 'human' ? ('human' as const) : v === 'agent' ? ('agent' as const) : ('auto' as const))),
  retry: clampedInt(0, 5, 0),
  maxTurns: clampedInt(1, 300, 60),
  timeoutMin: clampedInt(1, 120, 25),
  prompt: trimmedText(),
  effort: z.unknown().optional(),
  rung: z.unknown().optional(),
  check: z.unknown().optional(),
  app: z.unknown().optional(),
  // Narrowed the same way `gate` is: anything other than one of the two
  // recognized values reads as absent (repo) rather than failing the workflow.
  scope: z
    .unknown()
    .optional()
    .transform(v => (v === 'project' ? ('project' as const) : v === 'auto' ? ('auto' as const) : undefined)),
  memory: z.unknown().optional(),
  continueSession: z.unknown().optional(),
});

// An explicit `memory.categories` list, filtered to the closed vocabulary; an
// absent field, a non-object node, or a list with nothing valid left in it all
// mean the same thing - omitted, so a YAML that never mentioned `memory`
// round-trips unchanged (docs/memory-categories-plan.md, Phase 2). A list that
// was written empty is different: it is kept as `[]`, which tells the runner
// the stage wants no memory and no lessons at all (docs/workflow-speed-plan.md,
// Phase 4) - so an empty list is deliberate, and a list of only unknown names
// still falls back to the derived default.
function stageCategoriesField(v: unknown): LessonCategory[] | undefined {
  if (!isRecord(v) || !Array.isArray(v.categories)) return undefined;
  if (v.categories.length === 0) return [];
  const categories = v.categories.filter(isCategory);
  return categories.length ? categories : undefined;
}

// The index is only ever used to name a stage that has no usable id yet - once
// there is one, every message quotes the id instead, which is what a human reading
// the builder recognizes.
function stageSchema(index: number): z.ZodType<StageDef> {
  return (
    objectOr(`stage ${index + 1} is not an object`)
      .transform(raw => (raw.kind === 'parallel' ? convertParallelStage(raw) : raw))
      // `extends` names one of stagePresets.ts's presets; resolved here, before
      // stageFields ever sees the node, so the preset's keys are just more keys
      // the stage may or may not override (docs/workflow-simplification-plan.md,
      // Phase 3, "Presets"). An unknown preset name fails the stage the same way
      // a bad id or a missing prompt does - this is the one thing about `extends`
      // that is not forgiven.
      .transform((raw, ctx) => {
        try {
          return resolveStageExtends(raw) as Record<string, unknown>;
        } catch (err) {
          const label = raw.id ? `"${text(raw.id)}"` : `${index + 1}`;
          ctx.addIssue({ code: 'custom', message: `stage ${label}: ${errorMessage(err)}` });
          return z.NEVER;
        }
      })
      .pipe(stageFields)
      .transform((s, ctx) => {
        const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
        if (!STAGE_ID_RE.test(s.id)) {
          fail(`stage ${index + 1}: id must be short lowercase (letters, digits, dashes)`);
          return z.NEVER;
        }
        if (!s.prompt) {
          fail(`stage "${s.id}": prompt is required`);
          return z.NEVER;
        }
        const stage: StageDef = {
          id: s.id,
          title: s.title == null ? s.id : text(s.title),
          model: s.model,
          permissionMode: s.permissionMode,
          allowedTools: s.allowedTools ?? (s.permissionMode === 'default' ? READONLY_TOOLS : DEFAULT_TOOLS),
          gate: s.gate,
          retry: s.retry,
          maxTurns: s.maxTurns,
          timeoutMin: s.timeoutMin,
          prompt: s.prompt,
        };
        // Same rule as `check.escalate.effort` below, but junk here does not
        // reject the whole stage - it simply leaves `effort` absent, the way an
        // empty value does, since a bad top-level field is not worth failing a
        // hand-edited workflow over.
        if (s.effort != null) {
          const effort = text(s.effort).trim();
          if (EFFORT_VALUES.includes(effort)) stage.effort = effort;
        }
        // A rung in place of a model. Junk is dropped the same way a bad `effort`
        // is, leaving the stage on the model it named (or the default), rather
        // than failing a hand-edited workflow. `model` above is deliberately left
        // as it was: a rung governs at run time, but every reader that predates
        // rungs still finds a model to run.
        if (s.rung != null) {
          const rung = text(s.rung).trim();
          if ((RUNGS as readonly string[]).includes(rung)) stage.rung = rung as RungName;
        }
        // `check` is only serialized when present, so a workflow without checks
        // round-trips through YAML exactly as it did before they existed.
        if (s.check != null && s.check !== false) {
          const parsed = checkSchema(stage.id, stage.model).safeParse(s.check);
          if (!parsed.success) {
            fail(parsed.error.issues[0].message);
            return z.NEVER;
          }
          stage.check = parsed.data;
        }
        if (s.app === true || s.app === 'true') stage.app = true;
        // Only present when project or auto, same rule as `check`/`app`: a
        // repo-scope stage - the default, and every stage before this field
        // existed - round-trips through YAML with no `scope` key at all.
        if (s.scope === 'project' || s.scope === 'auto') stage.scope = s.scope;
        // Same rule as `app`: absent/false is the default (a cold start), so a
        // workflow that never mentions it round-trips through YAML unchanged.
        if (s.continueSession === true || s.continueSession === 'true') stage.continueSession = true;
        const categories = stageCategoriesField(s.memory);
        if (categories) stage.memory = { categories };
        return stage;
      })
  );
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, Math.round(n)));
}

// ---------- the workflow ----------

const finalizeSchema = z
  .unknown()
  .optional()
  .transform(v => {
    const f = isRecord(v) ? v : {};
    const pr: 'auto' | 'skip' = f.pr === 'skip' ? 'skip' : 'auto';
    // `sync`, like `commit`, is on unless the workflow says false.
    return { commit: f.commit !== false, pr, sync: f.sync !== false };
  });

const reflectionSchema = z
  .unknown()
  .optional()
  .transform(v => {
    if (v === false) return false as const;
    const r = isRecord(v) ? v : {};
    const reflection: { model: string; focus?: LessonCategory[] } = {
      model: r.model == null ? 'haiku' : text(r.model),
    };
    // `focus` steers what the reflection agent looks for - present only when it
    // names at least one category from the closed vocabulary.
    const focus = Array.isArray(r.focus) ? r.focus.filter(isCategory) : [];
    if (focus.length) reflection.focus = focus;
    return reflection;
  });

const workflowFields = z.object({
  name: trimmedText(),
  description: trimmedText(),
  // Kept raw: stages are parsed one at a time below, so a bad one can name its
  // own position in the list.
  stages: z
    .unknown()
    .optional()
    .transform(v => (Array.isArray(v) ? v : null)),
  finalize: finalizeSchema,
  reflection: reflectionSchema,
  // Anything but the literal 'video' reads as absent (code), the same
  // forgiveness a bad `gate` or `scope` gets.
  target: z
    .unknown()
    .optional()
    .transform(v => (v === 'video' ? ('video' as const) : undefined)),
});

// The one schema for the format. Everything else in this module - the YAML
// readers, the routes, the marketplace importer - goes through it.
export const WorkflowDefSchema: z.ZodType<WorkflowDef> = objectOr('workflow is not an object')
  .pipe(workflowFields)
  .transform((w, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (!w.name || w.name.length > 60) {
      fail('workflow name is required (max 60 chars)');
      return z.NEVER;
    }
    if (!w.stages || w.stages.length === 0) {
      fail('workflow needs at least one stage');
      return z.NEVER;
    }
    if (w.stages.length > 12) {
      fail('workflows are capped at 12 stages');
      return z.NEVER;
    }
    const stages: StageDef[] = [];
    for (const [i, raw] of w.stages.entries()) {
      const parsed = stageSchema(i).safeParse(raw);
      if (!parsed.success) {
        fail(parsed.error.issues[0].message);
        return z.NEVER;
      }
      stages.push(parsed.data);
    }
    if (new Set(stages.map(s => s.id)).size !== stages.length) {
      fail('stage ids must be unique');
      return z.NEVER;
    }
    return {
      name: w.name,
      description: w.description,
      ...(w.target ? { target: w.target } : {}),
      stages,
      finalize: w.finalize,
      reflection: w.reflection,
    };
  });

export function normalizeWorkflow(raw: unknown): WorkflowDef {
  const parsed = WorkflowDefSchema.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues[0].message);
  return parsed.data;
}

export function workflowFromYaml(yamlText: string): WorkflowDef {
  let raw: unknown;
  try {
    raw = yaml.load(yamlText);
  } catch (err) {
    throw new Error(`invalid YAML: ${errorMessage(err)}`);
  }
  return normalizeWorkflow(raw);
}

export function workflowToYaml(def: WorkflowDef): string {
  return yaml.dump(def, { lineWidth: 100, noRefs: true });
}
