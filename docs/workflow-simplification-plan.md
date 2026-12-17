# Workflow simplification plan: four builtins, the mechanics in the runner, and plans that become tasks

An ordered plan, agreed with Jwal on 2026-09-07, for making Friday's builtin workflows small enough to read in one sitting.
It follows [`workflow-revamp-plan.md`](./workflow-revamp-plan.md), which replaced parallel stages with checks, and [`workflow-speed-plan.md`](./workflow-speed-plan.md), which folded the Test and Self-review stages into the implement stage's check.
Both made each workflow shorter.
Neither touched the reason the files are long in the first place.

This plan was written against `main` at fff6186, with eight seed workflows in `packages/server/seed-workflows/` totalling 899 lines of YAML.

## The problem

The workflows are not complicated because there are eight of them.
They are complicated because each YAML file carries mechanics that belong in the runner, and that text is copied into every file.

What the eight files hold today:

| Workflow | Lines | Stages |
|---|---|---|
| Feature | 160 | plan, implement, verify, sync |
| Cross-repo change | 169 | scope, implement, test, verify, sync |
| Refactor | 149 | baseline, plan, refactor, prove, sync |
| Dependency upgrade | 113 | survey, upgrade, verify, sync |
| Bugfix | 104 | reproduce, fix, sync |
| Release prep | 80 | gather, prepare, verify |
| Investigate | 66 | investigate, report |
| Quickfix | 58 | implement, sync |

And what that text is made of:

- **The "Sync with main" stage** is copied word for word into six of the eight files: commit, fetch, merge the base branch, resolve conflicts, run the suite.
  It is a git procedure, not a decision about how a task is done.
  `finalize.ts` already owns the commit and the pull request; the merge is the same kind of job, one step earlier.
- **The browser-verify tutorial** in Feature's verify stage is about fifty lines teaching the worker how the flow helper works, how `friday-e2e run --changed` behaves, what evidence looks like, and how Android differs.
  None of that is about the task.
  The runner already tells a stage with `app: true` where the product is (`stage.ts`); it should also tell it how to drive and prove it.
- **The judge boilerplate** ("the command check already ran typecheck and the suite, do not re-run them", "report fail only for defects you are confident about", "list each one precisely") is repeated in every judge prompt.
  `checks.ts` already wraps every judge in `judgeProtocolBlock`; the rest of the framing belongs there too.
- **Four of the eight workflows are Feature with a different first stage.**
  Cross-repo change is Feature whose plan names repositories.
  Refactor is Feature whose check is "the suite before and after must match".
  Dependency upgrade and Release prep are real shapes, but rare ones that every project is seeded with whether or not it will ever cut a release.

Roughly a third of each file describes that workflow.
The rest is the same three blocks, six times over.

## Decisions

Jwal decided these on 2026-09-07.

1. The mechanics move out of YAML and into the runner first.
   A stage prompt says what the stage is for; the runner says how git, evidence and judging work.
2. Four builtins are seeded into every project: Feature, Fix, Quick and Investigate.
   Cross-repo change and Refactor fold into Feature.
   Dependency upgrade and Release prep leave the seed directory and become marketplace templates a person adds on purpose.
3. A stage may extend a named preset, so the duplication does not creep back once the files are short.
4. Edited builtin copies are overwritten by the migration, as every migration since v4 has done, with the previous definition written to the log.
   This is not new behaviour; it is stated here so nobody expects otherwise.
5. Workflows stop naming models.
   A stage names a rung on a ladder the project's Settings hold, and the ladder says which model and effort each rung is.
   The default ladder is Fable 5.1 at high for thinking, Opus 5 at high for building, and Sonnet at medium for mechanical work.
6. The model and its effort follow the task's effort level, automatically.
   Every task carries an effort level, light, standard or deep, proposed at creation and revised by the plan stage; the effort level shifts each stage's rung up or down.
   A person can always override the effort level on the rail, and escalation after a failed check round still bumps a single stage on its own.
   The values are light, standard and deep rather than low, medium and high, so a task's effort level is never confused with the CLI effort a rung runs at.
7. A plan that already exists becomes tasks without a whiteboard conversation.
   The Docs tab gains a Plans section; a plan document there breaks down into an umbrella and its tasks in one action, and shows whether it has been converted and how far those tasks have got.
   Designed in a separate session on 2026-09-07 and folded in here as Phase 4, since the breakdown is where a plan-born task's effort level is first proposed.

## Phase 1: the runner owns the mechanics

Four changes to the server, each with its own pull request, each leaving the existing YAML working unchanged.

### 1a. Sync becomes a finalize step

`WorkflowDef.finalize` in `packages/shared/src/api.ts` gains `sync: boolean`, default true.
When it is set and the workflow's last stage has ended, `finalize.ts` runs the procedure the sync stage's prompt describes today, as code rather than as a prompt:

1. Commit the branch (this is where Friday's own commit already happens).
2. Fetch the base branch; if the branch is already up to date, record "already up to date" and continue to the PR.
3. Merge the base branch into the branch.
4. If the merge is clean, run the project's check command and continue.
5. If the merge conflicts, or the check fails after the merge, start one worker stage, `sync`, with a short prompt: resolve these conflicts keeping both behaviours, then make the suite green.
   This stage uses the same model and turn budget the sync stages use today.

The result is that a clean merge costs no tokens at all, which is the common case, and the agent is only started when there is a judgement to make.
The run's timeline shows the sync as a finalize event, with the conflict stage as a normal stage when it ran.

The working rules in `prompts.ts` keep the line that allows a sync stage to commit, since Phase 3 still emits one for a conflict.

`RETIRED_BUILTINS` does not apply here; the migration in Phase 2 strips the `sync` stage from every builtin row and sets `finalize.sync`.
A custom workflow that still has its own sync stage keeps working.

### 1b. The flow tutorial becomes a runner block

`stage.ts` already adds a paragraph to a stage with `app: true` saying where the product is running.
That paragraph grows into a block, `appVerifyBlock`, that carries everything the Feature verify prompt teaches today: the flow file shape and location, `friday-e2e run --changed` in the foreground, iterate until it passes, attach the printed evidence, commit nothing, and the Android variant when `FRIDAY_APP_KIND` is `android`.
The block lives in `packages/server/src/services/runner/prompts.ts` next to the working rules, and its test asserts a preview for an `app: true` stage contains it and a stage without `app` does not.

A stage prompt for verification then reads, in full: "Verify this task's user-visible behaviour with one flow, and attach it as evidence."

### 1c. The judge framing becomes the runner's default

`judgeProtocolBlock` in `checks.ts` gains the sentences every judge prompt repeats today: the command check has already run and was green, do not re-run it, report fail only for defects you are confident about, list each one with file, line, what is wrong and what it should be, because the findings become the worker's next brief.
A judge prompt in YAML then says only what to look for in this stage.

The sentence about the command check is added only when the check has a `command`, so a judge-only check is not told about a command that never ran.

Already in the block since 2026-09-07, and kept: the `decision` field, through which a judge asks for a person only when the work is blocked on a choice the task never settled.
The builtin judged stages carry five rounds and `onExhausted: continue` since the same day, and the Phase 2 rewrite keeps both.

### 1d. A stage gets an effort

`StageDef` gains `effort?: string`, one of `EFFORT_VALUES`, and `workflow-schema.ts` validates it the way it already validates `check.escalate.effort`.
`workerFor` in `stage.ts` passes it to the CLI as `--effort` when no escalation overrides it.
Today a stage can only choose an effort for its retry after a failed check; this lets it choose one for its first attempt too, and Phase 3's ladder needs the field to write into.

## Phase 2: four builtins

With Phase 1 in, each seed file is rewritten to say only what is its own.

**Feature.**
Plan with a human gate, implement with a command check and a judge, verify with `app: true`.
The plan stage's prompt gains one sentence: when the project has more than one repository, name which repositories the change touches and what each one gets.
That is the whole of what Cross-repo change added, since the product-tasks program already gives the scope stage its project-wide workspace through `scope: project`; Feature's plan stage takes `scope: project` when the project has more than one repository, decided by the runner from the repository count the way `defaultWorkflowFor` decides today.

**Fix.**
Reproduce, then fix.
The reproduce-first rule is the one thing that separates it from Feature, and it is worth a workflow.
Bugfix is renamed to Fix; `RETIRED_BUILTINS` maps the old name.

**Quick.**
One stage, no gates.
Quickfix is renamed to Quick.

**Investigate.**
Unchanged in shape: read-only, no PR, `finalize.pr: 'skip'` and `finalize.sync: false`.

**What leaves the seed directory:**

- Cross-repo change: retired, successor Feature.
  A multi-repository project whose default is Cross-repo change gets Feature as its default.
- Refactor: retired, successor Feature.
  The one thing it did that Feature cannot, a baseline suite run before the change whose output the prove stage compares against, becomes a check option in Phase 3 rather than a workflow.
  Until then a person who wants it adds the template from the marketplace.
- Dependency upgrade and Release prep: moved to `marketplace-registry/workflows/` with entries in `index.json`, so Settings > Marketplace offers them.
  No new project is seeded with them.
  Existing rows were first left in place by migration v10; on 2026-09-08 Jwal asked for them gone, so migration v11 drops such a row once no task runs on it and it is not the project default, and keeps it, with a log line, while something still does.

The migration is `builtin_workflows_migrated_v9` in `migrateBuiltinWorkflows`, the same per-row rewrite every version since v4 has used, with the two renames and two retirements in `RETIRED_BUILTINS`, and the sync stage stripped from every builtin row.
The v6 back-fill after it must still be correct on a database that jumps from pre-v6 to v9; the note above `KEY` says how.

Target size after Phase 2: under 40 lines per file, under 150 lines for the four together.

## Phase 3: the ladder, task effort level, presets and the baseline check

**The ladder.**
A project setting, `model_ladder`, holds three rungs, each a model and an effort:

| Rung | For | Default |
|---|---|---|
| think | planning, judging, investigating | `claude-fable-5-1` at high |
| build | implementing, fixing, verifying the change | `claude-opus-5` at high |
| mechanical | syncing, reflection, one-line changes | `sonnet` at medium |

The Settings page shows it as a section in the same shape as the built-in agents section (`services/builtinAgents.ts`), one row per rung with a model picker and an effort picker.
`MODELS` in `workflow-schema.ts` gains `fable`, the CLI alias for Fable 5.1, so the picker can offer it; the full model id stays accepted as free text.
A project with no setting uses the defaults above.

**Rungs on stages.**
A stage may say `rung: think | build | mechanical` instead of `model`.
When it does, the runner reads the project's ladder when the stage starts and fills `model` and `effort` from the rung.
A stage that names a `model` outright keeps it, so a custom workflow that wants a specific model is not second-guessed.
A judge without its own model follows its stage's rung, as it follows its stage's model today.
The four builtins name only rungs after Phase 2 is rewritten to use them, so switching Opus for Fable on every implement stage is one Settings change.

**Task effort level.**
The `tasks` table gains `effort_level TEXT NOT NULL DEFAULT 'standard'`, one of `light`, `standard`, `deep`, with a migration entry and the matching `rows.ts` change.
Three things set it:

1. The task draft agent (`task_draft` in `builtinAgents.ts`, behind Improve with AI) returns an effort level and a one-line reason alongside the description it writes.
   The creation form shows the effort level as a chip next to priority; the person can change it before saving.
2. The plan stage's overview block gains a "Effort:" line, parsed where `PlanCard.tsx` parses the other lines.
   Approving the plan writes that effort level onto the task when it differs from the current one, and a line on the timeline says the plan changed the effort level and why.
   This is the more reliable of the two, since the planner has read the repository.
3. The rail shows the effort level as an editable chip on every task, so a person can override it at any time.
   A change takes effect on the next stage to start, not the one running.

**The effort level shifts the rung.**
When a stage's rung is resolved, the task's effort level moves it:

| Effort level | think | build | mechanical |
|---|---|---|---|
| light | build | mechanical | mechanical |
| standard | think | build | mechanical |
| deep | think at the next effort up | think | mechanical |

Two rules keep the table safe.
The top rung cannot go higher, so a deep task raises its effort by one step instead, capped at `xhigh`.
The mechanical rung never moves, since a merge or a copy edit gains nothing from a bigger model.
The resolved model and effort, and the effort level that produced them, go on the stage's `stage_start` event and the timeline line the runner already writes for an escalated worker ("on opus at high effort") is shown for every stage.
Escalation after a failed check round still applies on top: `check.escalate` bumps that one stage for its retry whatever the effort level said.

**Presets.**
`workflow-schema.ts` accepts `extends` on a stage, naming one of a small set of presets the server defines in a new `packages/server/src/services/stagePresets.ts`: `plan`, `implement`, `verify`, `investigate`.
A preset is a full `StageDef` minus `id` and `title`; the stage's own keys override the preset's, key by key, and `prompt` is appended to the preset's prompt rather than replacing it, since the preset's prompt is the mechanics and the stage's is the intent.
`workflowFromYaml` resolves `extends` before validation, so the rest of the server never sees it and `WorkflowDef` does not change.
The workflow editor's YAML view shows the file as written; its preview shows the resolved stage.

**The baseline check.**
`CheckDef` gains `baseline: true`.
When set, the runner runs the check command against the base branch before the stage starts, keeps the output, and after the stage runs it again and compares.
A difference is a failed round, with both outputs in the brief.
This is what Refactor's baseline and prove stages did by hand, in a form any workflow can use by setting one key.

## Phase 4: plans in Docs

The whiteboard is for brainstorming a feature with the agent and then breaking the agreed plan down.
A plan that already exists, as Markdown or a PDF, has no reason to go through a conversation first, yet today it must: `planMode.ts`'s `breakdown()` refuses to run until the session has a Claude session id, so a person has to send one "read this and confirm" message before the Break down button works.
This phase gives an existing plan its own front door and makes the plan document the thing every task under it reads.

**A kind on every document.**
The `docs` table gains `kind TEXT NOT NULL DEFAULT 'reference'`, one of `reference` or `plan`, and `umbrella_task_id INTEGER NULL` referencing `tasks`, with a migration entry and the matching `rows.ts` lines.
The Docs tab shows two sections, Reference and Plans, and the upload asks which kind a file is.
`@doc` references, staging into worktrees and everything else about a document stay exactly as they are; a plan is a document with two more columns.

**Breaking a plan down.**
A plan row's primary action is "Break down into tasks".
It calls a new route, `POST /projects/:projectId/docs/:docId/breakdown`, which:

1. Creates a plan session silently, named after the document, with the document's text as its first plan file.
2. Runs the existing breakdown prompt against that session with the document as its context, through a new `breakdownFromDoc()` in `planMode.ts` that shares everything with `breakdown()` except the session-id precondition.
3. Returns the same `BreakdownResult` the whiteboard returns.

The web opens the existing review dialog on that result.
Nothing is created until the person presses Create or, new here, Create and start, which marks the children ready and turns the project's auto-run on if it is off.
The batch route already records the plan session, and the umbrella's id is written back onto the document's `umbrella_task_id` in the same transaction.

**Each proposed task carries an effort level.**
`ProposedTask` gains `effort_level` and `effort_reason`, the breakdown prompt asks for them on every ticket, the review dialog shows the level as an editable chip per row, and the batch route stores it.
This is the third source of a task's effort level after the draft agent and the plan stage (Phase 3), and for a plan-born task it is the first one that runs.

**The state a plan row shows.**
The badge is derived, never stored as a flag, so it cannot go stale:

| State | Derived from | Shows |
|---|---|---|
| Not broken down | `umbrella_task_id` is null | The Break down action |
| Breaking down | A running plan session names this document | Progress from the session's live events |
| Converted | `umbrella_task_id` is set | "Converted to tasks" with a link to the umbrella, and "5 tasks, 2 done" from the umbrella's derived status |
| Done | The umbrella is done | "Done" |
| Changed since breakdown | The document's `updated_at` is later than the umbrella's `created_at` | "Break down the changes" |

**Break down the changes.**
Re-uploading a converted plan runs the breakdown again with the umbrella's existing children listed in the prompt as already-created tickets, so it proposes only what is new and never duplicates.
The new tickets land under the same umbrella.

**Long plans.**
`MAX_PROPOSED_TASKS` stays at six per review.
A plan with phases breaks down one phase at a time: the first breakdown proposes the first phase's tickets, and the umbrella card offers "Next wave" once every current child is done, which runs the breakdown again with the finished tickets listed and the instruction to propose the next phase.
The plan document is pinned to the umbrella through `umbrella_task_id` and staged into every child's worktree the way `@doc` references already are, so a wave reads what earlier waves finished and ticket descriptions can stay short.

**Where it meets the autopilot plan.**
[`autopilot-plan.md`](./autopilot-plan.md)'s Phase 1 pins a feature document to every umbrella and stages it into each child.
A plan document converted this way is that feature document; this phase builds that step with a Docs-tab front door, and the autopilot plan's Phase 1 is delivered when this phase lands.

**Docs.tsx.**
The page is 683 lines today, past the 400-line rule, so this phase splits it into `pages/docs/` with a barrel at the old path before adding the Plans section.

## Contract

Types changed, all in `packages/shared/src/api.ts` unless noted:

- `WorkflowDef.finalize` gains `sync: boolean`.
- `CheckDef` gains `baseline?: true`.
- `StageDef` gains `effort?: string` and `rung?: 'think' | 'build' | 'mechanical'`; `extends` exists only in `workflow-schema.ts` and is resolved before a `WorkflowDef` is built.
- `Task` gains `effort_level: 'light' | 'standard' | 'deep'`, and the task create and update bodies accept it.
- `TaskDraft` (what Improve with AI returns) gains `effort_level` and `effort_reason`.
- A new `ModelLadder` type, `{ think: Rung; build: Rung; mechanical: Rung }` with `Rung = { model: string; effort: string }`, read and written through the project settings route.
- `Doc` gains `kind` and `umbrella_task_id`; the doc create and upload bodies accept `kind`.
- `ProposedTask` gains `effort_level` and `effort_reason`; the batch body's rows accept `effort_level`, and the batch body gains `doc_id` so the route can write the umbrella back onto the plan document, and `start: boolean` for Create and start.
- A new `POST /projects/:projectId/docs/:docId/breakdown` returns a `BreakdownResult` and the plan session it made.
- `RunEvent` gains `finalize_sync` with `{ merged: boolean; conflicted: boolean; already_up_to_date: boolean }`, and `stage_start` gains `{ model, effort, effort_level }`, in `packages/shared/src/events.ts`.

Rows changed: `tasks` gains `effort_level`, and `docs` gains `kind` and `umbrella_task_id`, each through its own new `MIGRATIONS` entry and the matching lines in `rows.ts`.
`workflows.definition` is JSON and its shape is the `WorkflowDef` above, so it needs no migration.
The ladder is a project setting, not a column.

## The steps

All on one branch, `friday/workflow-simplification`, in the worktree `C:\Users\Jwal\Desktop\Friday-simplify`.
Steps 1 to 4 are Phase 1 and touch disjoint files, so they run at the same time.
Step 5 is the ladder and the rung, which the seed rewrite in step 6 writes against, so it runs before it.
Steps 8 to 10 are the rest of Phase 3 and run at the same time after step 7.
Steps 12 to 14 are Phase 4; 12 and 13 touch disjoint files and run at the same time, and 14 waits on both and on step 8, since a proposed task's effort level needs the column.

| Step | What | Files | Model |
|---|---|---|---|
| 0 | This document and the worktree | `docs/` | the session |
| 1 | `finalize.sync`: the merge in `finalize.ts`, the conflict stage, the `finalize_sync` event, tests | `runner/finalize.ts`, `runner/lifecycle.ts`, `shared/src/api.ts`, `shared/src/events.ts`, `finalize.test.ts` | opus |
| 2 | `appVerifyBlock` in `prompts.ts`, web and Android variants, test | `runner/prompts.ts`, `runner/stage.ts`, `prompts.test.ts` | sonnet |
| 3 | Judge framing in `judgeProtocolBlock`, conditional on a command check, test | `runner/checks.ts`, `checks.test.ts` | sonnet |
| 4 | `effort` on a stage: schema, `workerFor`, the `--effort` flag, test | `workflow-schema.ts`, `runner/stage.ts`, `stage.test.ts` | sonnet |
| 5 | The ladder: `ModelLadder` type, the project setting and its route, the Settings section, `fable` in `MODELS`, `rung` on a stage resolved in `workerFor`, the `stage_start` event fields, tests | `shared/src/api.ts`, `shared/src/events.ts`, `workflow-schema.ts`, `routes/projects.ts`, `services/modelLadder.ts`, `runner/stage.ts`, `pages/settings/` | opus |
| 6 | The four seed files rewritten with rungs; Dependency upgrade and Release prep moved to the registry with `index.json` entries; migration v9 with renames, retirements and sync stripped; `defaultWorkflowFor` reduced to Feature; tests | `seed-workflows/`, `marketplace-registry/`, `workflowSeeds.ts`, `workflowSeeds.test.ts` | opus |
| 7 | Integration: every gate green, one commit per step, a sandbox run of Feature end to end on a copy of the live database | everything | the session |
| 8 | Task effort level: the column and migration, `rows.ts`, the create and update bodies, the draft agent's `effort_level` and `effort_reason`, the creation form chip, the rail chip, the plan overview "Effort:" line and the write-back on approval, the shift table in `workerFor`, tests | `db/migrations.ts`, `db/rows.ts`, `routes/tasks.ts`, `services/tasks.ts`, `services/taskDraft.ts`, `runner/stage.ts`, `pages/task/rail/`, `pages/task/thread/PlanCard.tsx`, the create form | opus |
| 9 | `extends` and `stagePresets.ts`, resolved in `workflowFromYaml`, editor preview shows the resolved stage, tests | `workflow-schema.ts`, `services/stagePresets.ts`, `routes/workflows.ts`, `pages/workflows/` | sonnet |
| 10 | `baseline: true` on `CheckDef`, the pre-stage run and the comparison in `checks.ts`, tests | `runner/checks.ts`, `shared/src/api.ts`, `checks.test.ts` | sonnet |
| 11 | `docs/architecture.md`: the runner section for finalize sync, the app block, the ladder, task effort level, presets and the baseline check; the workflow section lists four builtins | `docs/` | haiku |
| 12 | Docs page split into `pages/docs/` with a barrel, then the Plans section, the kind on upload, the derived badge and its five states, tests | `pages/Docs.tsx`, `pages/docs/`, `pages/Docs.test.tsx` | sonnet |
| 13 | `docs.kind` and `docs.umbrella_task_id` with migration and `rows.ts`; `breakdownFromDoc()` and the doc breakdown route; the umbrella written back in the batch transaction; `start` on the batch route; "break down the changes" and "next wave" as the same call with the existing children listed; tests | `db/migrations.ts`, `db/rows.ts`, `services/planMode.ts`, `services/docs.ts`, `routes/docs.ts`, `routes/tasks.ts`, `shared/src/api.ts` | opus |
| 14 | `effort_level` and `effort_reason` on `ProposedTask`, the breakdown prompt, the review dialog chip, Create and start, the umbrella card's Next wave; tests | `services/planMode.ts`, `pages/PlanMode.tsx` (BreakdownModal), `pages/board/UmbrellaCard.tsx` | sonnet |
| 15 | `docs/architecture.md`: the Docs section gains Plans; `docs/autopilot-plan.md` Phase 1 marked as delivered by this phase | `docs/` | haiku |

**Status:** all fifteen steps built and committed on friday/workflow-simplification on 2026-09-07, plus scope: auto, the plan document staged into child worktrees, and a rung-display and phone-layout fix found in the sandbox pass on port 4623 against a copy of the live database (migration v10 verified: 25 Bugfix and 5 Quickfix tasks followed their renamed workflows, defaults moved to Feature, no dangling rows). Gates green: 1298 server, 971 web, 21 e2e. Not yet merged; the live instance still runs the previous main.

Agents never commit; the session gates and commits each step.

## Verification

Every step: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, all green.

Phase 1, once: a sandbox copy of the live database on port 4623, with the current eight-workflow seeds still in place, runs a Feature task through to a PR.
The sync stage in the YAML still runs as a stage, and finalize does not merge a second time.
This proves the runner change is safe before any YAML changes.

Phase 2, once: the same sandbox, migrated to v9.
The log names every replaced and retired row.
A project that had Cross-repo change as its default now has Feature.
A Feature task on a two-repository project gets a plan stage with the project workspace and names both repositories.
A Fix task reproduces before it fixes.
A Quick task opens a PR from one stage.
An Investigate task ends without a branch merge or a PR.
A task whose merge conflicts gets a sync stage and a merge commit; a task whose merge is clean gets neither and its timeline shows `finalize_sync` with `merged: true`.

Phase 3, once: the same sandbox.
Improve with AI on a one-line copy change proposes light; on a description that names three subsystems it proposes deep, and the chip shows the reason.
A standard Feature task's plan stage starts on Fable at high and its implement stage on Opus at high, and each stage's timeline line says so.
The same task set to light runs its implement stage on Sonnet; set to deep, on Fable.
A plan whose overview says "Effort: deep" on a task created as standard changes the effort level when approved, with a timeline line saying why, and the implement stage that follows starts on Fable.
Changing the ladder's build rung to Opus at extra high in Settings changes the next implement stage's effort without touching any workflow.
A failed check round on a light task still escalates that one stage to the model its check names.

Phase 4, once: the same sandbox.
Upload a three-phase Markdown plan as a plan document; the Plans section shows it as not broken down.
Break it down: the review dialog opens with at most six tickets for the first phase, each with an effort level and a reason, and nobody typed a message.
Create and start: the umbrella appears on the board with its children ready, auto-run is on, and the document's badge reads converted with the umbrella linked and the count of done tasks.
Open one child's worktree during its run and find the plan document staged in it.
Re-upload the plan with one more item: the badge reads changed since breakdown, and Break down the changes proposes exactly that item and nothing already created.
Finish every child: the umbrella card offers Next wave, and the badge reads done once the last wave is.

After the merge, on the live instance: open Settings > Workflows and count four builtins; open Settings and find the ladder with its three defaults; open Marketplace and find Dependency upgrade and Release prep; run one Quick task to a PR and read the model and effort on its stage line; upload one real plan to Plans and break it down.

## Out of scope

- Autopilot's counter agent on the finalize sync.
  [`autopilot-plan.md`](./autopilot-plan.md) gates every stage hand-off; the conflict stage from Phase 1a is a normal stage and gets a gate like any other, so that plan needs no change here.
  A gate on the merge itself, when it is clean, is Autopilot's decision to make.
- The workflow editor's form view for `extends`; the YAML view is enough for now.
- Removing custom workflows people wrote against the old shape; a custom workflow with its own sync stage keeps running.
- Changing what the seed directory is for in the desktop build (`packages/desktop/seed-workflows` is a copy made at build time and follows the server's directory).
