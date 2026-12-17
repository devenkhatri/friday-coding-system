import path from 'node:path';
import { one, many, run as dbRun, parseJson } from '../../db.js';
import type { TaskRow, ProjectRow, RepoRow, CommentRow, LabelRow, QuestionRow } from '../../db/rows.js';
import * as attachments from '../attachments.js';
import * as docs from '../docs.js';
import { foldStagedPlans } from '../handoffs.js';
import * as memorySelect from '../memorySelect.js';
import * as mcpService from '../mcp.js';
import * as learning from '../learning.js';
import * as taskUpdates from '../taskUpdates.js';
import * as spec from '../spec.js';
import * as planQuestions from '../planQuestions.js';
import { type WorkflowDef, type StageDef } from '../../workflow-schema.js';
import { PORT, WORKTREES_DIR } from '../../env.js';
import { slug, nowIso, truncate } from '../../util.js';
import { taskNumber } from '../tasks.js';
import type { RunRow, StageState } from './state.js';
import { workspaceLayout } from './workspace.js';
import { workspaceRulesBlock, taskReportsBlock } from './workspaceBlocks.js';
import { syncedReposBlock } from './siblingBlock.js';
import { codeMapBlock } from './codeMapBlock.js';
import { videoBlock } from './videoBlock.js';

// Everything an agent is told: the task, the repo state, memory, the run so far,
// the two marker protocols, and the manifest a finished run puts in its PR.

// A comment is meant for the agent only when it opens with "@friday". Anchored, so
// mentioning Friday mid-sentence while talking to a colleague is not an instruction.
export const ADDRESSED_TO_FRIDAY = /^\s*@friday\b[:,]?\s*/i;

export function protocolBlock(): string {
  return [
    '## Protocols (mandatory)',
    '1. Decision questions: if you reach a decision that materially changes the outcome and genuinely requires the human',
    '   (ambiguous requirements, irreversible or user-visible choices), END your reply with a single line:',
    '   FRIDAY_QUESTION {"question":"...","options":["option 1","option 2"],"context":"one short sentence of why"}',
    '   Then stop. Prefer deciding yourself whenever the answer is recoverable or clear from context or memory.',
    '2. Stage completion: when your stage work is complete, END your final reply with a single line:',
    '   FRIDAY_STAGE_RESULT {"status":"done","summary":"2-4 sentences: what you did and key decisions"}',
    '   If you could not complete the stage: FRIDAY_STAGE_RESULT {"status":"failed","summary":"what blocked you"}',
    '   If the prompt listed lessons as [L<id>], the result may carry "applied":[<ids>] naming the ones you actually followed.',
    '3. Evidence: the stage result may carry an "evidence" array showing what you actually did, which a human reads when reviewing.',
    '   Each item is either a file you produced - {"title":"Login screen after the fix","path":"screenshots/login.png"} -',
    '   or text you captured - {"title":"Test run","text":"14 passed, 0 failed"}. Paths are relative to your working directory.',
    "   Attach real output: a test run, a command's result, a screenshot of the change. Never invent evidence, and never claim a",
    '   check passed without showing it. If you have nothing to show, leave the array out rather than padding it.',
    '4. The marker must be raw JSON on one line, the last line of your reply, no code fence. Never emit both markers in one reply.',
    '5. Proposing tasks: propose only work that is outside your task and necessary for it or the feature. Do not do that work and do not',
    '   pad the list. The stage result may carry "proposals": [{"title":"...","description":"what and why","depends_on":[0,"#123"],"blocks_me":false}],',
    '   at most six. depends_on names an earlier entry of the same list by position, or an existing task as "#<task id>". Set "blocks_me":true',
    '   only when you cannot finish this task without it; the run then waits until that task is done.',
  ].join('\n');
}

// Everything an agent needs to know about the task, the repo state, memory, and
// what already happened in this run. Shared by workers and judges. A preview
// (the editor showing what a stage's agent would receive) reads the same way
// but writes nothing to disk and stands in a placeholder for a missing task.
// `texts` is anything else the agent is about to be told (its stage instructions,
// a judge's brief) that may name a document with @doc:<slug>.
export interface ContextOptions {
  preview?: boolean;
  texts?: string[];
  // The judge reviews finished work with memory in hand (the team's standing
  // rules still apply to it) but never applies a lesson mid-task the way a
  // worker does, and it only ever emits one verdict marker - so its prompt
  // drops the lessons block entirely rather than carrying rules it cannot act
  // on (docs/workflow-speed-plan.md, Phase 4).
  skipLessons?: boolean;
}
const PLACEHOLDER_TASK = {
  id: 0,
  title: '(the task this workflow runs on)',
  description: '(its description, as written on the ticket)',
  priority: 'P2',
  parent_id: null,
};
type ContextTask = TaskRow | typeof PLACEHOLDER_TASK;

// The ticket as the agent reads it: the spec at its current version, the parent
// it belongs to, only the comments written at Friday, and only the updates
// nobody has folded back into the description yet.
function taskSection(
  task: ContextTask,
  parent: Pick<TaskRow, 'id' | 'title'> | null,
  addressed: (CommentRow & { user_name: string | null })[],
  updates: ReturnType<typeof taskUpdates.openUpdates>,
): string {
  const taskLines = [
    `## Task #${task.id}: ${task.title}  (spec v${spec.currentVersion(task.id)})`,
    `Priority: ${task.priority}`,
  ];
  if (parent) taskLines.push(`This is a subtask of #${parent.id}: ${parent.title}`);
  if (task.description?.trim()) taskLines.push('', task.description.trim());
  if (addressed.length) {
    taskLines.push('', '### Instructions from the team');
    for (const c of addressed) {
      taskLines.push(`- ${c.user_name ?? 'User'}: ${truncate(c.body.replace(ADDRESSED_TO_FRIDAY, '').trim(), 500)}`);
    }
  }
  if (updates.length) {
    taskLines.push('', '### Updates not yet in the spec');
    for (const u of updates)
      taskLines.push(`- (${u.created_at.slice(0, 10)}, ${u.user_name ?? 'Someone'}) ${truncate(u.body, 500)}`);
    taskLines.push('Treat these as part of the task. The spec above predates them.');
  }
  return taskLines.join('\n');
}

export function contextBlocks(
  run: RunRow,
  stages: StageState[],
  branch: string,
  stageId: string,
  opts: ContextOptions = {},
): string[] {
  const found = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', run.task_id);
  if (!found && !opts.preview) throw new Error(`task #${run.task_id} is gone`);
  const task = found ?? PLACEHOLDER_TASK;
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', run.project_id);
  const comments = many<CommentRow & { user_name: string | null }>(
    `SELECT c.*, u.name AS user_name FROM comments c LEFT JOIN users u ON u.id = c.user_id WHERE c.task_id = ? ORDER BY c.id`,
    task.id,
  );
  const labels = many<Pick<LabelRow, 'name'>>(
    'SELECT l.name FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = ?',
    task.id,
  ).map(l => l.name);
  const parent = task.parent_id
    ? one<Pick<TaskRow, 'id' | 'title'>>('SELECT id, title FROM tasks WHERE id = ?', task.parent_id)
    : null;

  // Only comments addressed to Friday reach a run. The discussion thread is where
  // a team talks to each other and to Friday about a task, and most of what is said
  // there is context for people, not instructions for an agent - feeding all of it
  // in silently meant an aside could redirect the work. Writing "@friday ..." is the
  // deliberate act that makes a comment part of the run.
  const addressed = comments.filter(c => c.kind === 'user' && ADDRESSED_TO_FRIDAY.test(c.body)).slice(-5);
  // Changes asked for after the spec was written. Only the ones nobody has folded
  // back into the description yet - a folded update is already in the spec above,
  // so repeating it here would say the same thing twice.
  const updates = taskUpdates.openUpdates(task.id);

  // Files a person attached to the ticket, copied into the worktree where the
  // agent can open them with Read. Inside the worktree rather than beside it so a
  // stage that wants to refer to one in code has a path that means something.
  const inputs = attachments.listFor('task', task.id).filter(a => a.kind === 'input');
  const staged = opts.preview
    ? inputs.map(
        a =>
          `- ${path.join(run.worktree, '.friday', 'attachments', a.filename)}${a.title ? ` - ${a.title}` : ''} (${a.media_type})`,
      )
    : attachments.stage(inputs, path.join(run.worktree, '.friday', 'attachments'));
  const attachmentSection = attachments.promptSection(staged);

  // Documents the text refers to as @doc:<slug> - in the spec, the team's
  // instructions, the open updates or the stage's own instructions - staged
  // beside the attached files, once each, and named the same way.
  // Everything the task or this stage says: for @doc: references, and for
  // deciding which of the project's other repositories this stage should see.
  const referenceTexts = [
    task.title,
    task.description,
    ...addressed.map(c => c.body),
    ...updates.map(u => u.body),
    ...(opts.texts ?? []),
  ];
  const refDocs = docs.resolve(run.project_id, referenceTexts);
  const docsDir = path.join(run.worktree, '.friday', 'docs');
  const docLines = opts.preview
    ? refDocs.map(d => docs.describeLine(d, docs.stagedPath(d, docsDir)))
    : docs.stage(refDocs, docsDir);

  // A task born from breaking a plan document down reads that plan the same
  // way an @doc: reference does, without needing one written into its
  // description - the plan is pinned to the umbrella task through
  // docs.umbrella_task_id, and this task's parent is that umbrella
  // (docs/workflow-simplification-plan.md, Phase 4). Deduplicated against an
  // explicit @doc: reference to the same document, which needs no second copy.
  const planDocs = task.parent_id
    ? docs.plansForUmbrella(task.parent_id).filter(d => !refDocs.some(r => r.id === d.id))
    : [];
  const planLines = opts.preview
    ? planDocs.map(d => docs.describePlanLine(d, docs.stagedPath(d, docsDir)))
    : docs.stage(planDocs, docsDir, docs.describePlanLine);
  // The staged copy carries every sibling's handoff within a fixed budget: the
  // oldest fold to one line each first, the plan itself never (services/handoffs.ts).
  if (!opts.preview) foldStagedPlans(planDocs, docsDir);
  // Once a sibling has concluded its handoff sits in the plan document; say so
  // in a sentence, only where a plan is staged so a plain task's prompt is unchanged.
  const docsSection = [
    docs.promptSection([...docLines, ...planLines]),
    planLines.length
      ? "Working rule: this plan's Handoffs section records what the tasks before this one did. Do not redo what a handoff says is done."
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  // What this stage wants from memory: its own `memory.categories` when the
  // workflow names one, else the derived default from its id and title - see
  // docs/memory-categories-plan.md, Phase 2. A stage id the workflow no longer
  // has (or a run with no parseable workflow_def at all) wants everything, same
  // as before categories existed. An explicit, empty `memory.categories` means
  // the stage wants no memory and no lessons at all - stageCategories signals
  // that with `null`, distinct from the empty array a derived default with no
  // matching rule can also return (docs/workflow-speed-plan.md, Phase 4). The
  // code map block below opts out the same way (docs/code-map-plan.md,
  // decision 8): a stage that wants no memory gets no map either.
  const wf = parseJson<WorkflowDef | null>(run.workflow_def, null);
  const stageDef = wf?.stages.find(s => s.id === stageId);
  const categories = stageDef ? learning.stageCategories(stageDef) : [];

  // The task workspace a project-scope run works across, computed once and
  // shared by the working rules below and the code map block, which both need
  // every repository's worktree (or, for a reference repository, the checkout
  // path it reads in place) - see workspace.ts's WorkspaceRepo.
  const layout = run.scope === 'project' ? workspaceLayout(run.task_id) : null;
  const codeMapDirs: { dir: string; name?: string }[] = layout
    ? layout.repos.map(r => ({ dir: r.path, name: r.name }))
    : [{ dir: run.worktree }];
  const codeMapSection = categories === null ? '' : codeMapBlock(codeMapDirs, { stageId });

  // Every report a project-scope stage of this task has already written, on
  // this run or an earlier one - the audit a repo-scope run fans out from, or
  // an earlier project-scope stage of the same lead. Every run of the task
  // gets this, not just project-scope ones: a repo-scope implement stage is
  // exactly the reader a scope stage's plan is for.
  const reportsSection = taskReportsBlock(run, docsDir, !!opts.preview);

  // A project-scope stage works across the whole task workspace rather than
  // one dedicated worktree, so its working rules are a different shape
  // entirely (docs/product-tasks-plan.md, Phase 2c) - built from the task
  // workspace's layout instead of the run's own branch/worktree.
  const rules =
    run.scope === 'project'
      ? workspaceRulesBlock(layout!, stageId)
      : [
          '## Working rules',
          `- You are inside a dedicated git worktree on branch "${branch}" (base: "${run.base_branch}"). Work only in this directory: you may read the project's other repositories at the paths this prompt gives for them, but never write to them - Friday blocks it.`,
          '- Never switch branches and never push. Do not create commits or merge, with one exception: when your stage instructions explicitly tell you to (for example a sync stage merging the base branch into this branch and committing the result). Friday makes the final commit after the run.',
          '- Match the existing code style and conventions of the repository.',
          "- Never leave a command running in the background when you end your reply: wait for every test, build or e2e run to exit first. Friday's checks start the moment your stage ends, and a process you left behind will hold files they need.",
          '- Follow the memory notes and the lessons below unless they are clearly inapplicable.',
        ].join('\n');

  const memBlock =
    categories === null
      ? ''
      : memorySelect.promptBlock(project, {
          text: [...referenceTexts, ...labels].join('\n'),
          categories,
        });
  const syncedBlock = syncedReposBlock(run, project, referenceTexts);

  // Lessons learned from earlier failures, ranked for this stage and task; the
  // few that apply go in as hard rules, not as a dump. Skipped along with
  // memory when the stage explicitly wants none, and also for a judge, which
  // reviews finished work rather than applying a lesson mid-task.
  let failBlock = '';
  if (categories !== null && !opts.skipLessons) {
    try {
      failBlock = learning.lessonsBlock(
        run,
        stageId,
        [task.title, task.description ?? '', ...labels].join('\n'),
        categories,
      );
    } catch {
      /* a ranking error must not block the stage */
    }
  }

  // The most recently finished stage is what the next one usually needs most -
  // the plan stage's summary is the implementer's brief, for instance - so it
  // gets far more room than the ones before it (docs/workflow-speed-plan.md,
  // Phase 3).
  const done = stages.filter(s => s.status === 'done' && s.summary);
  const priorBlock = done.length
    ? '## Earlier stages of this run\n' +
      done.map((s, i) => `- ${s.title}: ${truncate(s.summary, i === done.length - 1 ? 1500 : 300)}`).join('\n')
    : '';

  // Every answered question, attributed by who answered it: a person's answers
  // read exactly as they always have, and an answer with no user on it is
  // Friday's own - the counter agent deciding on Autopilot (autopilot.ts), or
  // a plan gate Auto Approve Plans settled - and is said to be, so no later
  // stage, judge or counter-agent call is told a person approved what Friday
  // did. Which of the two it was is a decisions row away.
  const qas = many<QuestionRow>('SELECT * FROM questions WHERE run_id = ? AND answer IS NOT NULL ORDER BY id', run.id);
  const byCounter = new Set(
    many<{ question_id: number }>(
      `SELECT question_id FROM decisions WHERE run_id = ? AND question_id IS NOT NULL AND verdict NOT IN ('pending', 'park')`,
      run.id,
    ).map(d => d.question_id),
  );
  const answeredBy = (q: QuestionRow): string =>
    q.answered_by != null
      ? ''
      : byCounter.has(q.id)
        ? ' (answered by Friday on Autopilot, not by a person)'
        : ' (answered by Friday automatically, not by a person)';
  const qaBlock = qas.length
    ? '## Decisions already made in this run\n' +
      qas.map(q => `- Q: ${truncate(q.question, 200)}\n  A: ${truncate(q.answer, 200)}${answeredBy(q)}`).join('\n')
    : '';

  // The MCP servers the project turned on, named so the agent reaches for them.
  const mcpBlock = mcpService.forRun(run.project_id)?.prompt ?? '';

  const blocks = [
    taskSection(task, parent, addressed, updates),
    attachmentSection,
    docsSection,
    // A video run's brand kit, providers and approved storyboard (videoBlock.ts).
    videoBlock(run, wf, stageId, !!opts.preview),
    codeMapSection,
    reportsSection,
    rules,
    memBlock,
    syncedBlock,
    mcpBlock,
    failBlock,
    priorBlock,
    qaBlock,
  ];

  // The static cost of this run's prompts, as characters. A preview (the editor
  // showing what a stage would receive) writes nothing, same as everywhere else
  // in this function - it never touches a real run's books.
  if (!opts.preview)
    dbRun('UPDATE runs SET context_chars = context_chars + ? WHERE id = ?', blocks.join('\n\n').length, run.id);

  return blocks;
}

// How to drive and prove the product for a stage with `app: true`: the flow
// file shape and where it lives, running it in the foreground, iterating
// until it passes, attaching the printed evidence, and the Android variant.
// This used to be copied into every browser-verify stage's own YAML prompt
// (fifty-odd lines, word for word in every workflow that verified in a
// browser); now the runner adds it once, for any stage that asks for the
// product, the same way startStageApp (runner/stageApp.ts) hands that stage
// FRIDAY_APP_URL or FRIDAY_DEVICE_SERIAL as environment variables
// (docs/workflow-simplification-plan.md, Phase 1b). A stage's own prompt then
// only needs to say what to verify, not how.
export function appVerifyBlock(): string {
  return [
    '## Driving the product',
    'FRIDAY_APP_KIND says what the product is and how to reach it: "web" (FRIDAY_APP_URL), ' +
      '"android" (FRIDAY_DEVICE_SERIAL, FRIDAY_APP_ID), "desktop" (FRIDAY_CDP_URL, the running app\'s ' +
      'debugging port), or "other" - nothing was started, because this project has nothing Friday can ' +
      'start for you. If FRIDAY_APP_USER and FRIDAY_APP_PASSWORD are set, sign in with them. Drive the ' +
      'product the way a person would, record what you see, and attach it as evidence.',
    [
      '### Signing in',
      'If the product wants a sign-in and FRIDAY_APP_USER is not set, or the credentials you were given are',
      'refused, look in the repository first (seed scripts, fixtures, env samples, the README, test',
      'helpers), then try signing up for an account in the scratch instance, and only then ask with a',
      'FRIDAY_QUESTION line. When you signed in with credentials that did not come from the environment,',
      'report them in your FRIDAY_STAGE_RESULT as "login":{"user":"...","password":"..."} so the next run',
      'starts with them. Pass the password to friday-e2e as FRIDAY_APP_PASSWORD so it is masked in every',
      'still, and never write it in your summary or anywhere else.',
    ].join('\n'),
    [
      "1. Write one flow for this task's user-visible behaviour with Friday's flow helper, as a file",
      '   e2e/friday/<short-task-slug>.spec.mjs:',
      '',
      "     export default async ({ flow }) => flow('What this flow shows', async ({ page, step }) => {",
      "       await page.goto('/');",
      "       await step('Open the dashboard', async () => { await page.getByRole('heading', { name: /Good/ }).waitFor(); });",
      "       await step('Click the profile button', async () => { await page.getByRole('button', { name: 'Jwal' }).click(); });",
      "       await step('The menu shows Sign out', async () => { await page.getByRole('menuitem', { name: 'Sign out' }).waitFor(); });",
      '     });',
      '',
      "   `page` is a Playwright Page; page.goto('/') resolves against FRIDAY_APP_URL (read the",
      '   variable; never guess a port). Name each step for what a reviewer should see. A step that',
      '   throws fails the flow with the state at that moment.',
      '2. Run it in the foreground: friday-e2e run --changed. Wait for it to exit before doing',
      '   anything else - do not start it in the background or move on while it is still running. It',
      '   runs only the flows added or changed on this branch against the base branch, not the whole',
      '   repository - do not run or fix a flow this task did not touch. It records the whole flow,',
      '   takes a still after every step, and prints the evidence items to attach. It exits 1 when a',
      '   step fails.',
      '3. Iterate until it passes. If the flow itself was wrong (a selector, a wait), fix the flow and',
      '   run it again. If the product is wrong, fix the product on this branch, then run the flow',
      '   again - the flow is the proof. Keep iterating in the foreground until friday-e2e run',
      '   --changed exits 0.',
      '4. This stage is the verification: there is no separate check behind it. End the stage only',
      '   once the flow has passed, with the printed evidence items attached exactly as printed, for',
      '   example "evidence":[{"dir":"e2e-evidence/what-this-flow-shows","manifest":"manifest.json"}].',
      '   Commit nothing: Friday commits the flow with the rest of the branch. If you cannot make the',
      '   flow pass, that is a failed stage - end by saying precisely what is wrong rather than',
      '   reporting done.',
    ].join('\n'),
    'Android only, when FRIDAY_APP_KIND is "android": the app with id FRIDAY_APP_ID is installed on ' +
      "the emulator FRIDAY_DEVICE_SERIAL, and the flow's body receives `device` instead of `page`: " +
      "`await device.launch()`, `device.waitFor({ text: 'Sign in' })`, `device.tap({ text: 'Sign in' })` " +
      "or `{ id: 'email' }` or `{ desc: 'Search' }` (text and desc take a RegExp), `device.type('hello')`, " +
      '`device.press(\'back\')`. Everything above still applies, reading "page" as "device".',
    'Desktop only, when FRIDAY_APP_KIND is "desktop": the app is already running and the helper attaches ' +
      "to its window over FRIDAY_CDP_URL, so the flow's body receives the same `page` - drive the window " +
      'that is open instead of calling page.goto(). Everything above still applies, except that a desktop ' +
      'flow records stills rather than a video.',
    [
      '### When the recipe does not fit',
      "The flow above is this stage's default proof, and the best one: a reviewer can watch it. Use it",
      "whenever the task's change is visible in the product Friday started for you.",
      '',
      'Depart from it only when the change genuinely is not visible there - FRIDAY_APP_KIND is "other" and',
      'nothing was started, the change lives in an API, a CLI, a migration or a background job, or the',
      'configured product is the wrong surface for what this task did. Then choose your own way to prove',
      'the behaviour: call the API with curl, run the CLI, exercise the code path directly, read the',
      "product's logs. Attach what you captured as evidence - a text item",
      '(`{"title":"POST /api/tasks returns 201","text":"..."}`) or a file you wrote',
      '(`{"title":"Migration output","path":"tmp/migrate.log"}`) - and say in your summary why you verified',
      'it this way rather than with a flow. Never report a stage done on reasoning alone: whatever route',
      'you take, it ends with output you actually produced.',
      '',
      'If proving the behaviour needs something you cannot get on your own - a credential, an account, an',
      'API key, access to a system, or permission to touch something real - ask the human with a',
      'FRIDAY_QUESTION line (see the protocol below) and stop there. Never invent a secret, never fake a',
      'credential, and never pretend a step passed that you could not run.',
    ].join('\n'),
  ].join('\n\n');
}

export function buildStagePrompt(
  run: RunRow,
  wf: WorkflowDef,
  stage: StageDef,
  stages: StageState[],
  opts: ContextOptions = {},
): string {
  return [
    `You are an autonomous Friday AI agent executing stage "${stage.title}" of workflow "${wf.name}".`,
    ...contextBlocks(run, stages, run.branch, stage.id, { ...opts, texts: [stage.prompt] }),
    `## Your stage instructions\n${stage.prompt}`,
    stage.app ? appVerifyBlock() : '',
    // Only the plan stage asks inline questions: it is the one stage whose output
    // a later stage treats as decisions already made, so a fork left undecided
    // here would otherwise get silently resolved by whichever stage hits it next.
    stage.id === 'plan' ? planQuestions.questionsPromptBlock() : '',
    protocolBlock(),
  ]
    .filter(Boolean)
    .join('\n\n');
}

// What a stage's agent would receive, for the editor: the real project memory
// and protocols around a task of the project (its latest run's branch when it
// has one), or a placeholder task when the project has none yet. Nothing is
// staged or written; the worktree path is the one the run would use.
export function previewStagePrompt(projectId: number, wf: WorkflowDef, stage: StageDef, taskId: number | null): string {
  const task = taskId ? one<TaskRow>('SELECT * FROM tasks WHERE id = ? AND project_id = ?', taskId, projectId) : null;
  const last = task ? one<RunRow>('SELECT * FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT 1', task.id) : null;
  const repo = one<RepoRow>('SELECT * FROM repos WHERE project_id = ? ORDER BY id LIMIT 1', projectId);
  const branch =
    last?.branch ?? `friday/${task ? `${taskNumber(projectId, task.id)}-${slug(task.title).slice(0, 40)}` : 'task'}`;
  const run: RunRow = {
    id: last?.id ?? 0,
    task_id: task?.id ?? 0,
    project_id: projectId,
    repo_id: repo?.id ?? 0,
    scope: 'repo',
    workspace: null,
    workflow_id: null,
    workflow_name: wf.name,
    workflow_def: JSON.stringify(wf),
    status: 'preview',
    stage_index: 0,
    stages: '[]',
    branch,
    worktree: last?.worktree ?? path.join(WORKTREES_DIR, branch.replace(/^friday\//, '')),
    base_branch: last?.base_branch ?? repo?.default_branch ?? 'main',
    pr_url: null,
    cost_usd: 0,
    turns: 0,
    error: null,
    started_by: null,
    started_at: nowIso(),
    finished_at: null,
    lessons_used: null,
    input: null,
    diff_stat: null,
    budget_waived: 0,
    context_chars: 0,
    resume_status: null,
    token: null,
  };
  return buildStagePrompt(run, wf, stage, [], { preview: true });
}

// What the pull request says about the evidence. The files themselves stay in
// Friday and are not committed, so this is a manifest plus a way back to them:
// a reviewer inside the network follows the link, and one outside it at least
// knows proof exists and what it covers rather than taking the summary on trust.
export function evidenceSection(taskId: number, projectId: number): string {
  const items = attachments.listFor('task', taskId).filter(a => a.kind === 'evidence');
  if (!items.length) return '';
  const base = `http://localhost:${PORT}/projects/${projectId}/board?task=${taskId}&tab=evidence`;
  return [
    '## Evidence',
    ...items.map(
      a =>
        `- ${a.title ?? a.filename} (${a.media_type.startsWith('image/') ? 'screenshot' : a.media_type.startsWith('video/') ? 'video' : a.filename})`,
    ),
    '',
    `Captured during the run and kept on the Friday ticket: ${base}`,
  ].join('\n');
}
