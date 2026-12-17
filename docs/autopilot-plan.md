# Autopilot plan: from a feature someone wants to a merged branch with no hands on the wheel

A person says "this is a feature I want to develop", decides it is good to go, and walks away.
Friday breaks the feature into tasks, runs the ones that can run together, holds the ones that depend on them, drafts more tasks when the work turns out to need them, confirms every stage hand-off with a person or an agent as the workflow says, collects evidence, opens the pull requests, merges them into one branch, and reports that the feature shipped.
When Autopilot is off, the same machinery stops at each decision a person owns and asks them, exactly as Friday does today.

Two words this plan uses throughout:

- A **feature** is what a person asks for and what the board shows: one card, one page, several tasks under it.
  In the database a feature is an umbrella task, the parent-with-children the product-tasks program built, and this plan never adds a second kind of parent.
- A **gate** is the hand-off from one stage to the next.
  Every gate is configured on the stage: a person confirms it, an agent confirms it, or nothing confirms it.

This plan was written on 2026-09-06 against `main` at 399412f and refreshed on 2026-09-30 against `main` at ffbe763.
Part of it has been built, in a narrower shape than first written: a per-task Autopilot switch, the counter agent for gates, questions and checks, the decisions table, and the feature document through plan-docs.
This refresh keeps the principle, the flow, and the challenge questions, and rewrites everything else as a buildable plan for the work that remains.
It ships as stacked pull requests, foundation first, each green on its own, and each chunk has an exit criterion.
The work happens on branch `friday/autopilot-2` in a worktree at `C:/Users/Jwal/Desktop/Friday-autopilot`.

## The principle

In the words of the request that started this plan:

- A person says what feature they want, and Friday breaks that feature into tasks.
- A feature, once declared good to go, runs to a merged branch with no human intervention.
- Every hand-off from one stage to the next is configured: a person confirms it, or an agent confirms it.
  This is not a blind pass to the next stage; when no person is in the loop, an agent is.
- A task that finds it needs more tasks drafts them, and a person confirms them.
  Under Autopilot nobody confirms, but the counter agent is always in the loop.
- One toggle in the Tasks tab turns Autopilot on and off.
- Every task under one feature shares one context, so no task repeats what a sibling already worked out.
- Friday sees which tasks can run together and which must wait, and runs them in that order on its own.
- Everything lands in one branch, the base branch set in project settings, and then the plan is done.

Two rules this plan adds to those, because they are what make "no human intervention" safe enough to switch on:

- **Every decision Friday makes for a person is written down where that person would have made it.**
  A gate approved by the counter agent, a question it answered, a proposal it accepted, a merge it performed: each is a decision row on the task's timeline with the reasoning, and each can be reopened.
- **Autopilot pauses itself before it makes things worse.**
  A decision the counter agent will not make, a merge it cannot get past, or a streak of failures parks that task for a person and lets the rest of the plan continue.
  It never silently retries into a wall.

## Where the code stands today

Read [`product-tasks-plan.md`](./product-tasks-plan.md) first; this plan builds directly on it.
Everything below is what exists on `main` at ffbe763.
CI (GitHub Actions) has been removed from the repository, so this plan treats CI as absent everywhere: only `release.yml` and dependabot remain, and nothing in Autopilot reads or waits for a PR's check runs.

### Built

- **A per-task Autopilot switch.**
  `tasks.autopilot` (migration `0052-tasks-autopilot`, `INTEGER NOT NULL DEFAULT 0`) is set by the PATCH route (`routes/tasks.ts:770`) through `runner.setTaskAutopilot` (`runner/autopilot.ts:509`), from the Properties rail and the New Task dialog (`components/AutopilotSwitch.tsx`, `pages/board/newTask/AskStep.tsx`).
  PRs #166, #176, and #180.
  The column is not nullable, so "off" and "never set" read the same; Chunk B has to fix that before an umbrella flag can mean "follow the project".
- **A three-value gate.**
  `GATES = ['auto', 'agent', 'human']` is in `packages/shared/src/api.ts:717`, `workflow-schema.ts` accepts it, and the editor labels `agent` "Friday confirms".
  `counterDecides()` in `runner/autopilot.ts` decides a gate on an `agent` stage whatever the task's switch says.
  No seed uses `agent`: `seed-workflows/feature.yaml` and `investigate.yaml` have one `gate: human` each (the plan stage and the report stage), and `fix.yaml` and `quick.yaml` have none, so question 8's defaults are not applied.
- **The counter agent, for three of the five touchpoints.**
  `runner/autopilot.ts` runs the built-in agent `counter_gate` (opus, medium; `builtinAgents.ts:139`), reads the worktree read-only, answers with the marker `FRIDAY_DECISION`, and handles a gate, an agent question, and an exhausted check.
  For a check it returns a `guide` verdict that steers the worker with a brief, at most `MAX_STEERS_PER_STAGE = 2` times per stage, and it never passes rejected work.
  It always parks when unsure, and a budget question is left to a person.
  A `decisions` row is written pending before the call and settled after it, and `recoverPendingDecisions()` (called from `runner/recovery.ts`) asks again about a call a restart interrupted.
- **The decisions table and interventions.**
  `0053-decisions-table` holds `question_id`, `stage_id`, `kind` (`gate | question | check`), `verdict` (`pending | approve | reject | answer | guide | park`), `answer`, `reasoning`, `cost_usd`, and `decided_at`.
  `0054-interventions-stage` lets a held message name the stage it is for.
- **The feature document, through plan-docs instead of `tasks.feature_doc_id`.**
  `docs.kind` (`0047-docs-kind`), `docs.umbrella_task_id` (`0048-docs-umbrella-task-id`), `plan_sessions.doc_id` (`0049-plan-sessions-doc-id`), `services/docPlans.ts`, and `services/planBreakdownFromDoc.ts` convert a plan document into an umbrella with children.
  The plan document is staged into every child's worktree under `.friday/docs/`, and a person drives the "next wave" breakdown by hand.
  There is no `feature_doc_id` and this plan does not add one.
- **The board runs tasks on its own, up to a point.**
  `services/scheduler.ts` `kick()` starts `ready` tasks while `auto_run` is on, up to `max_concurrent`, and skips a task whose `task_deps` rows point at a task that is not `done` (`scheduler.ts:46-58`).
  `done` means merged: `services/pr-watch.ts` settles a merged PR and pushes "Merged and done" (`pr-watch.ts:46`), and `services/bulkMerge.ts` ("Merge All") merges Review tasks one at a time with a bounded `merge_all` conflict agent.
  Nothing merges a PR when a task reaches Review.

### Not built

- **A fresh base before a worktree.**
  `gitops.refreshBaseBranch()` exists (`gitops.ts:500`) but only `runner/followups.ts` calls it.
  `runner/lifecycle.ts:370-373` and `runner/workspace.ts:148-150` create a worktree off the local base without fetching.
- **A merge method.**
  `gitops.mergePr()` hardcodes `gh pr merge --merge` (`gitops.ts:397`), and its only caller is `bulkMerge.ts:205`.
- **Project and umbrella Autopilot.**
  The Board toolbar still has the two-way Auto-run / Paused button (`pages/board/Board.tsx:537-541`).
- **A circuit breaker and budgets.**
- **Proposals.**
  Only `runner/leadSpawn.ts` (a project-scope lead's `subtasks`, created as `ready` children with no confirmation) and `runner/proposedFollowUp.ts` (one proposed follow-up per stage result) exist, and this plan reuses both.
- **Handoffs.**
  Nothing appends a per-child section to the plan document, and there is no fold budget when the document is staged.
- **Auto-merge and `counter_merge`.**
- **A scheduler rule for running siblings.**
  The scheduler waits on `task_deps` edges only; two tasks with no edge and the same files still race.
- **A feature-shipped summary and notification.**
- **"Develop this feature" front doors, the exceptions queue, the feature page section, a decisions list with Reopen, and the seed update that sets `agent` gates.**

### Every place a person is required today

1. **Whiteboard breakdown.**
   `services/planMode.ts` `breakdown()` proposes at most six tickets; nothing lands until the person confirms in the breakdown review dialog.
2. **Human gates.**
   `StageDef.gate: 'human'` parks the run as `waiting` with a gate question; the Feature workflow's plan stage and the Investigate workflow's report stage are gated this way.
   Under a per-task Autopilot switch the counter agent takes it.
3. **Agent questions.**
   A stage can ask a question mid-run; under a per-task Autopilot switch the counter agent takes it.
4. **Exhausted check loops.**
   `CheckDef.onExhausted` decides what happens after the last round.
   The Feature and Fix seeds use `continue`, not `human` as the 2026-09-06 text said, so a person is asked there only where a workflow sets `human`.
5. **Review and merge.**
   `finalize.ts` `concludeTask()` puts the task in `review`; a person merges the PR, presses Approve, or runs Merge All.
6. **Proposed subtasks.**
   Only a project-scope lead can spawn them, and without confirmation.

### Shared context between tasks

A run sees its task docs staged under `.friday/docs/` (including the umbrella's plan document), the sibling block (`runner/siblingBlock.ts`), and memory selected under a budget.
It cannot see what a sibling did: no summary of what the first three tasks changed reaches the two that depend on them.
That is Chunk F.

### Branching

A run's base branch is `gitops.resolveBaseBranch(repo.path, repo.default_branch)`, so "everything into one branch" is a setting: each repository's base branch on the Repositories tab of project settings.
This plan never names a branch; wherever it says the base branch it means that setting.

## Challenge questions, and their status

Each question is marked with one of three statuses:

- **Settled by what was built**: the code answers it.
- **Settled by the owner on 2026-09-30**: a decision, recorded under Decisions below.
- **Assumed**: the answer the plan is built on, still open to change; changing it changes the plan in the way stated.

### Trigger and scope

1. **What is "good to go"?**
   Settled by the owner on 2026-09-30: a "Develop this feature" button shows the proposed tickets for review first, then arms Autopilot on the umbrella and starts.
   The existing breakdown review dialog gains "Confirm and develop".
2. **Where does a person say "this is a feature I want"?**
   Assumed: the Whiteboard, where the plan files are the feature's description, and the New task dialog, where a "Develop as a feature" choice runs the same breakdown on the drafted ticket through a plan session Friday opens for it.
   A plain task stays a plain task.
3. **Is Autopilot a project switch, a plan switch, or both?**
   Settled by the owner on 2026-09-30: both.
   A project-wide switch, a per-feature (umbrella) flag inherited by its children, and the task's own switch, with precedence set by one function, `isDriving(task)`.
4. **Does Autopilot also cover tasks created by hand?**
   Settled by the owner on 2026-09-30: yes.
   With the project switch on, every `ready` task follows it unless the task or its umbrella says otherwise explicitly.
5. **What happens when you turn it off mid-flight?**
   Assumed: running stages finish, nothing new is auto-decided, every pending decision becomes a question for a person, and nothing is merged by Autopilot.
   Turning it back on resumes from those questions.
   The per-task switch already behaves this way through `counterDecides()` at decision time.

### Decisions and the counter agent

6. **What counts as a decision the counter agent must make?**
   Settled by what was built for a human gate, an agent question, and an exhausted check.
   Assumed for the rest: a set of proposed tasks and the merge.
   The whiteboard confirmation stays a person's, as the owner decided for question 1.
7. **How is a stage hand-off configured?**
   Settled by what was built: `auto`, `agent`, and `human`, with "Friday confirms" as the label for `agent`.
8. **Which gate should the built-in workflows use by default?**
   Assumed and not yet applied: planning gates stay `human`, a stage with a `check` stays `auto`, and every other stage that hands work forward becomes `agent`.
   In the Feature workflow that turns `verify` and `review` into agent gates and leaves `sync` alone.
   Chunk G ships it as a seed migration.
9. **Can the counter agent refuse?**
   Settled by what was built: it approves, rejects with a brief (a `guide` for a check), or parks, and it always parks when unsure.
   Assumed and not built: the per-project "never park, always decide" setting.
10. **Is the counter agent one agent or several?**
    Settled by what was built in part: `counter_gate` covers gates, questions, and checks.
    Assumed for the rest: `counter_proposals` and `counter_merge` as separate keys so each can be given its own model and effort in Settings.
11. **Which model?**
    Settled by what was built for the gate (opus, medium).
    Assumed: opus for `counter_merge`, sonnet for `counter_proposals`, all re-pointable.
12. **Does the counter agent see the same thing a person would have?**
    Settled by what was built: yes, read-only, and it never edits.

### Drafting new tasks

13. **Who may propose a task?**
    Assumed: any stage of any run, through a `proposals` list in its stage result.
    Today a lead's `subtasks` and one `proposed_task` follow-up exist and are folded into the same table.
14. **Where do proposed tasks go?**
    Assumed: as siblings under the same umbrella, with dependency edges the proposer names, never a second level of nesting.
    A task with no umbrella gets one created around it on the first proposal.
15. **Can a proposal duplicate a sibling?**
    Assumed: the proposals agent merges a duplicate into the existing task as a comment.
16. **What limits proposals?**
    Assumed: at most six per stage result and at most twenty children per umbrella, after which proposals are parked for a person even under Autopilot.
17. **How does confirmation look when Autopilot is off?**
    Assumed: a "Proposed tasks" panel on the umbrella's page with Accept, Edit, and Reject, a push notification, and a board badge.

### Shared context

18. **What is the shared context, concretely?**
    Settled by what was built: the plan document, linked to the umbrella through `docs.umbrella_task_id` and staged into every child's worktree.
    It replaces the `feature.md` document and the `tasks.feature_doc_id` column of the 2026-09-06 plan.
19. **Who writes into it?**
    Assumed: Friday, through a `handoff` built-in agent (haiku), at most 1,500 characters per finished child.
20. **Does every child get the whole document?**
    Assumed: up to a 24,000 character budget, oldest handoffs folded first into one-line entries, the plan section never folded.
21. **Is the document also the place a person edits?**
    Settled by what was built: it is an ordinary project doc, editable in the Docs tab.

### Ordering and parallelism

22. **Where do dependencies come from?**
    Assumed: the plan's stated order, derived file overlap, and a proposal's `depends_on`, plus one new rule: a task that touches files a running sibling touches waits.
23. **How many at once?**
    Settled by what was built: the project's `max_concurrent`.
24. **When does a dependent task start?**
    Assumed: after every task it depends on is `done`, on a freshly fetched base branch (Chunk A).

### Merging

25. **One branch means what, exactly?**
    Settled by the owner on 2026-09-30: the base branch that the repository names in project settings, never a hardcoded branch.
    Friday never pushes to the base branch directly; the PR stays as the audit trail.
26. **Merge method?**
    Settled by the owner on 2026-09-30: squash by default, a per-project setting with merge and rebase as alternatives, applying to Merge All and to auto-merge.
27. **What must be true before a merge?**
    Settled by the owner on 2026-09-30, with CI absent: the last stage's check passed, evidence is attached, the PR is mergeable, and the `counter_merge` verdict is pass.
28. **How long to wait for CI?**
    Obsolete: CI is absent, so there is nothing to wait for.
29. **Conflicts at merge time?**
    Assumed: the existing bounded `merge_all` conflict path, then the merge decision again on the resolved result; a second conflict parks the task.
30. **A merged task breaks the base branch?**
    Assumed: out of scope; the verify and judge stages are the guard.

### Safety and cost

31. **What stops a runaway?**
    Assumed, defaults kept by the owner: three consecutive failed or parked tasks, or one merge that could not be resolved, pauses Autopilot on that project with the reason shown on the control.
32. **A budget?**
    Assumed, defaults kept by the owner: a per-umbrella cap on total agent turns and on wall-clock, both settable, both parking the umbrella when hit.
33. **What does a person see afterwards?**
    Assumed: the feature page holds the plan, every decision, every PR, and the evidence, and one push notification says the feature shipped or needs them.

### Interface

34. **Where is the toggle?**
    Settled by the owner on 2026-09-30: the board toolbar becomes a three-way control, Paused / Auto-run / Autopilot, and auto-merge is its own on/off button beside it.
35. **Does a task page say when Autopilot is driving?**
    Assumed: a badge on the card, the header, and the rail, and every decision row names the agent that made it.
    The rail already shows the per-task switch.

## The flow we want

The walkthrough for a plan of five tasks, three independent and two dependent, with Autopilot on.

1. **Describe the feature.**
   The person says what they want, on the Whiteboard over a few turns, or in a paragraph in the New task dialog.
   The plan document is the durable output either way.
2. **Develop.**
   The person presses "Develop this feature", reviews the proposed tickets in the breakdown dialog, and presses "Confirm and develop".
   Friday creates the umbrella with five children and their edges, links the plan document, arms Autopilot on the umbrella, and marks the children `ready`.
3. **Fan out.**
   The scheduler starts tasks A, B, and C within `max_concurrent`.
   D and E wait on the board, showing what they wait for.
4. **Decide, not ask.**
   Task A's workflow has a human gate on its plan stage and an agent gate on its verify stage.
   The gate agent reads the ticket, the plan document, and the stage's overview block, and approves the plan with reasoning; a decision row appears on A's timeline.
   Task B's agent asks a question mid-run; the gate agent answers it from the plan and records the answer as a decision.
5. **Draft more.**
   Task C's implement stage finds that a migration nobody planned is needed.
   It proposes one task and marks its own result as blocked on it.
   The proposals agent checks the proposal against A through E, finds no duplicate, and creates task F as `ready` under the umbrella with C now depending on F.
   C's run ends as `waiting on F`; when F merges, C restarts on a fresh base.
6. **Merge.**
   A finishes with the judge's pass and evidence attached, opens a PR against the base branch, and lands in Review.
   With auto-merge on, the merge agent reads the PR and the evidence, and Friday merges it with the project's merge method.
   A is `done`; its handoff section is appended to the plan document.
7. **Continue.**
   D depended on A and B; when B merges too, D starts on a fresh base branch with both handoffs in its plan document.
8. **Done.**
   E merges last, the umbrella's status trigger sets it `done`, Friday posts the feature summary on the umbrella, and the person gets one notification.

With Autopilot off, the same flow stops at step 2 for the ticket confirmation, at step 4 for the gate and the question, at step 5 for the proposal, and at step 6 for the merge, and the board shows each stop exactly as it does today.

## Decisions

### Settled by the owner on 2026-09-30

1. **Scope.**
   Add a project-wide Autopilot switch and a per-feature (umbrella) flag.
   The board toolbar becomes a three-way control: Paused, Auto-run, Autopilot.
   An umbrella's flag, where null follows the project, is inherited by its children, and a task's own switch still wins when set explicitly.
   Precedence, most specific first: the task's own explicit setting, then the umbrella's explicit setting, then the project.
   One function, `isDriving(task)` in `services/autopilot.ts`, implements it, and every caller uses it.
   It replaces the direct read of `tasks.autopilot` in `autopilotOn()` and `counterDecides()` in `runner/autopilot.ts`.
   A project paused by the circuit breaker makes `isDriving` false for every task on it until a person clears the pause.
2. **Auto-merge is its own switch.**
   A project setting, default off, shown on the board toolbar beside the Autopilot control and in Settings.
   When on, a task that reaches Review with an open PR goes through a `counter_merge` agent.
   On pass Friday merges it into the base branch that the repository names in project settings, never a hardcoded branch; on reject or park it stays in Review for a person.
   Auto-merge acts on any task, not only on Autopilot-driven ones, because it is its own switch and a person who turns it on has said so; a project can therefore run Autopilot with auto-merge off, or auto-merge with Autopilot off.
   With CI absent, the merge conditions are: the last stage's check passed, evidence is attached, the PR is mergeable, and the `counter_merge` verdict is pass.
3. **Merge method.**
   Squash by default, a per-project setting with merge and rebase as alternatives, applying to Merge All and to auto-merge.
4. **"Develop this feature" reviews first.**
   It shows the proposed tickets in the existing breakdown review dialog as "Confirm and develop", then arms Autopilot on the umbrella and starts.

### Kept from the original plan

- **A feature is an umbrella task.**
  The board, the page, and the notifications say "feature"; the database, the triggers, and the scheduler keep the umbrella.
- **The gate has three values, and Autopilot adds no fourth.**
  It answers `human` gates with the same agent an `agent` gate already uses.
- **Autopilot is a policy over the existing machinery, not a new runner.**
  Every stop a person makes keeps its code path; Autopilot inserts a counter agent in front of it and records what it decided.
- **Proposals are a table, not a task status.**
  Adding a `proposed` task status would touch the board columns, the umbrella triggers, the scheduler, the portability export, and every status list in the web.
- **The feature document is the plan document.**
  It is a project doc linked to the umbrella through `docs.umbrella_task_id`, staged by the existing docs path.
  No new storage.
- **Decisions are their own table.**
  A comment could not drive the circuit breaker, the exceptions badge, or a Reopen action.
- **Merging stays behind a PR.**
  The PR keeps the revert point and the evidence link in one place.

### Still open, with the recommendation first (assumed)

- **Whether a proposal may carry repositories.**
  Assumed: no; every child is a product task and scopes its own repositories, as leadSpawn's subtasks do today.
- **Whether the gate agent may edit the plan it approves.**
  Assumed: no; it approves, rejects with a brief, or parks.
- **Whether Autopilot should accept a workflow whose last stage is a human report.**
  Assumed: no; there is nothing to merge, so Autopilot parks it as "report ready" and moves on.

## How the work is run

- One worktree, `C:/Users/Jwal/Desktop/Friday-autopilot`, on `friday/autopilot-2` off `main` at ffbe763, with `npm ci` run there.
  The main checkout serves the live instance on port 4520 and is never edited by this program.
- Each chunk names a model per step.
  Sonnet does most implementation, haiku does mechanical sweeps and per-file edits, and opus is used only for the `counter_merge` and proposals prompts, which are subtle.
  The session model reviews each chunk, runs the sandbox pass, and commits.
- Agents never commit, and never run `git stash`, `checkout`, `reset`, or `clean`.
  The session runs the four checks (typecheck, lint, format:check, test) and commits one step at a time.
- Migrations: the latest shipped on `main` is `0054-interventions-stage`, and the video program has reserved `0055` to `0058`.
  This program's migrations therefore start at `0060` and are listed under their chunks.
  The ids are re-checked at branch time and, if still unshipped, renumbered to the next free id; a shipped id is never renumbered.
  Each migration updates `db/rows.ts` in the same step, and each new table gets a builder in `test/fixtures.ts`.
- Conflicts are expected with two branches in flight.
  `friday/verification-discovery` is moving app-start code out of `runner/stage.ts` into `runner/stageApp.ts`, which touches Chunk E's stage-result reading.
  `friday/video` touches `docs.ts`, `evidence.ts`, and stage env, which touches Chunk F's docs staging and Chunk C's evidence reading.
  Rebase onto `main` before starting each of those chunks.
- Nothing is pushed and no PR is opened until asked.

### Order and parallelism

- **A then B, in sequence.**
  They are disjoint in behaviour but both add migrations and touch `db/rows.ts`, the project PATCH schema, and the Settings Runs tab.
- **After B, three tracks can run in parallel** because their files are disjoint apart from registry entries the session merges:
  - Track 1: C then D, in sequence, because both hook `runner/autopilot.ts`, `finalize.ts`, and the project settings.
  - Track 2: E, which owns `services/proposals.ts`, `runner/stage.ts`, `leadSpawn.ts`, and `proposedFollowUp.ts`.
  - Track 3: F, which owns `services/docs.ts` staging, the handoff agent, and the export.
  - The shared touch points are `builtinAgents.ts` (new keys), `db/migrations.ts`, and `db/rows.ts`, which the session merges in chunk-letter order so ids stay stable.
- **G after C, D, E, and F**, since it wires their pieces into the front doors, the queue, and the feature page.
- **H last.**

## Chunk A - Fresh base and the merge method

Small, and every later chunk assumes it.

### A1. Fresh base before a worktree (sonnet)

`runner/lifecycle.ts` (around line 370) calls `gitops.refreshBaseBranch()` before `ensureWorktree()` whenever the repository has a remote, with the project's GitHub token, and notes on the run's timeline when the base moved.
`runner/workspace.ts` (around line 148) does the same for each worktree it opens.
A fetch that fails is a note, not a failure; the worktree is created off the local base as today.
Tests: a run whose origin gained a commit after the task was created gets a worktree containing it; a failing fetch still starts the run.

### A2. Merge method (sonnet)

Migration `0060-projects-merge-method` adds `merge_method TEXT NOT NULL DEFAULT 'squash'` to `projects`.
`gitops.mergePr()` takes `method: 'squash' | 'merge' | 'rebase'` and maps it to `--squash`, `--merge`, or `--rebase`, with a subject and body for the squash commit built from the task title and run summary.
`bulkMerge.ts` passes the project's method.
`pr-watch.ts` needs no change to settle a merge, since it only observes merged PRs, but the "merged on GitHub" path is checked to be method-agnostic.
`db/rows.ts`, the `Project` payload in `packages/shared/src/api.ts`, the project PATCH zod schema, and the Settings Runs tab follow.
Tests: `mergePr` builds the right arguments per method; the PATCH rejects an unknown method; Merge All uses the setting; the Settings control saves it.
An existing project migrates to `squash` as the owner decided, a change from today's merge commits that the migration comment states.

### Exit criterion

A task on a repository whose base branch is set in project settings, with a commit pushed to origin's copy of that branch after the task was created, gets a worktree that contains that commit; and Merge All on a project set to squash lands one commit per task.

## Chunk B - Project and umbrella Autopilot scope

### B1. Schema and `isDriving` (sonnet)

Migration `0061-autopilot-scope`:

- `tasks.autopilot_mode TEXT NULL` (`on | off`, null means follow), backfilled `on` where `tasks.autopilot = 1`.
  The old `tasks.autopilot` column stays for the shipped migration's sake and stops being read; `setTaskAutopilot` writes the new column.
  An old explicit off cannot be told from never set, so it backfills as null, which is the correct reading under the project default of off.
- `projects.autopilot INTEGER NOT NULL DEFAULT 0`, `projects.autopilot_paused_reason TEXT NULL`, and `projects.autopilot_when_stuck TEXT NOT NULL DEFAULT 'park'` (`park | decide`).

`services/autopilot.ts` exports `isDriving(task)` with the precedence from Decision 1, and `runner/autopilot.ts` `autopilotOn()` and `counterDecides()` call it.
Setting the project switch on also sets `auto_run`.
The `Task` payload carries `autopilot: boolean | null` and a resolved `driving: boolean` for badges.
Tests: a table test of `isDriving` over task, umbrella, project, and pause combinations; the backfill; PATCH validation.

### B2. Three-way control and badges (sonnet)

`Board.tsx` replaces the Auto-run / Paused pair (lines 537-541) with Paused / Auto-run / Autopilot, wired to `PATCH /api/projects/:id`; when paused by the breaker it shows the reason and a press clears it.
`UmbrellaCard`, the umbrella page header, and `PropertiesRail` show an Autopilot badge saying which level is in force, and the umbrella gets a switch with three states: follow the project, on, off.
`AutopilotSwitch.tsx` and the New Task dialog use the tri-state value.
Tests through `userEvent` for the control, the umbrella switch, and the badges.

### Exit criterion

With the project on Autopilot, a child of an umbrella whose flag is off runs with its gates parked for a person, and a child with its own explicit on inside that umbrella is decided by the counter agent.

## Chunk C - Auto-merge and `counter_merge`

### C1. The switch (sonnet)

Migration `0062-projects-auto-merge` adds `auto_merge INTEGER NOT NULL DEFAULT 0` to `projects`.
The board toolbar gets an on/off button beside the Autopilot control, and Settings Runs gets the same control; `db/rows.ts`, the payload, and the PATCH schema follow.

### C2. The merge decision (opus for the prompt, sonnet for the rest)

Built-in agent `counter_merge` (opus, medium) in `builtinAgents.ts`, sharing the `FRIDAY_DECISION` marker and read-only context of `counter_gate`.
`services/autopilot.ts` listens for a task reaching `review` from `concludeTask()` and, when the project's `auto_merge` is on, asks `counter_merge` with the PR set, each PR's diff stat and body, the evidence sets and attachments, and the last judge verdicts.
Before the call it checks the mechanical conditions: the last stage's check passed, evidence is attached, and each PR is mergeable; a failure parks without spending the agent.
The verdict is `merge` or `park`, written as a `decisions` row of kind `merge`; it may not request changes.
On `merge`, `bulkMerge.ts` merges that one task with the project's merge method through the existing per-repository order, the `merge_all` conflict path, and `settleMerged()`.
A conflict resolved by the agent goes back through `counter_merge` once; a second conflict, or a failed resolve, leaves the task in Review and counts toward the breaker in Chunk D.
One merge runs per project at a time, using the lock `bulkMerge.ts` already holds.

Tests with `mockClaude` and a stubbed `gitops`: a clean Review task merges and lands `done` with a decision row; a park leaves it in Review; auto-merge on with Autopilot off still merges; auto-merge off never calls the agent; two conflicts stop.

### Exit criterion

With auto-merge on and the fake agent scripted to pass, a task reaching Review merges into the repository's base branch with the configured method and lands `done`; scripted to park, it stays in Review with the reasoning on its timeline.

## Chunk D - Circuit breaker and budgets

### D1. Breaker (sonnet)

`services/autopilot.ts` `noteOutcome(taskId, outcome)` is called from `concludeTask()`, `markRunFailed()`, and every park.
Three consecutive failed or parked tasks on one project, or one unresolvable merge from Chunk C, set `projects.autopilot_paused_reason`; only a person pressing the control clears it.
`isDriving` already reads the pause (Chunk B).

### D2. Budgets (sonnet)

Migration `0063-projects-autopilot-budgets` adds `autopilot_max_turns INTEGER NULL` and `autopilot_max_hours INTEGER NULL` to `projects`.
Spend is read from `services/usage.ts`; exceeding either cap parks every not-yet-started child of that umbrella with a decision row saying so, and the umbrella's page shows turns and hours spent.
The Settings Runs tab holds the caps.

Tests: three parks pause the project and the control reports the reason; a person's press clears it; a cap parks the unstarted children; a paused project's tasks all read not driving.

### Exit criterion

A scripted run of three consecutive parked tasks pauses Autopilot on the project, the board control names the reason, and sibling tasks that are already running finish.

## Chunk E - Proposals

### E1. Schema and record (sonnet)

Migration `0064-task-proposals` creates `task_proposals` with `id, project_id, umbrella_id NULL, source_task_id, source_run_id, source_stage_id, title, description, depends_on TEXT NOT NULL DEFAULT '[]', status (pending | accepted | rejected | merged), created_task_id NULL, merged_into_task_id NULL, decided_by NULL, decided_via NULL ('person' | 'counter'), reason, created_at, decided_at NULL`.
`depends_on` holds task ids and, for a proposal that depends on another in the same batch, `proposal:<id>` entries resolved on acceptance.
`db/rows.ts`, a `TaskProposal` payload in `packages/shared/src/api.ts`, and `makeProposal` in `test/fixtures.ts` follow.
`runner/stage.ts` reads a `proposals` array (at most six, with an optional `blocks_me`) from any stage's stage result, and `services/proposals.ts` `record()` writes the rows, resolves the umbrella (creating one around a plain task on the first proposal), and posts one activity comment.
`runner/leadSpawn.ts` subtasks and `runner/proposedFollowUp.ts` follow-ups are recorded through the same table as `accepted` rows, so there is one record of every task an agent drafted.
A `blocks_me` proposal ends the stage as `waiting` with a `questions` row of kind `proposal`, resuming when that task is `done`.
`runner/prompts.ts` documents the field: propose only work that is out of your scope and necessary.

### E2. Accept, reject, and the panel (sonnet)

`GET /tasks/:id/proposals`, `POST .../proposals/:pid/accept` (optional edited title, description, and `depends_on`), and `.../reject` (with a reason), validated through `validate.ts`.
Accept calls the existing `createTask()` under the umbrella and wires `task_deps`; an accept beyond twenty children is refused.
The umbrella page gets a "Proposed tasks" panel with Accept, Edit, and Reject, the board toolbar gets a "N proposed" badge, and a push notification goes out when a run parks on a proposal.

### E3. `counter_proposals` (opus for the prompt, sonnet for the rest)

Built-in agent `counter_proposals` (sonnet, low).
When the umbrella is driving, `record()` asks it with the rows, the umbrella's children and pending proposals, and the plan document.
Each row is accepted through the same accept path a person uses, rejected with a reason, or merged into an existing task as a comment; every verdict is a `decisions` row of kind `proposal`.
The ceiling still parks.

Tests: two proposals write two pending rows and `blocks_me` parks the run; accept with edits, reject with a resume, and the ceiling; leadSpawn subtasks appear as accepted rows; a duplicate merges into the existing task; a web test through `userEvent` for the panel.

### Exit criterion

A task with no umbrella proposes one blocking task; the board shows it parked with one proposal pending; accepting it creates an umbrella with both tasks, runs the new one, and resumes the first when it is done.
Under Autopilot the same proposal is accepted or merged by the counter agent with a decision row.

## Chunk F - Handoffs into the plan document

### F1. The handoff agent (sonnet, with haiku as the agent's own model)

Built-in agent `handoff` (haiku, low) in `builtinAgents.ts`.
When a child task concludes, from `concludeTask()`, it summarises the child from its stage summaries, diff stat, and decisions in at most 1,500 characters under fixed headings: Changed, Interfaces, Decisions, For later tasks.
The text is appended to the umbrella's plan document as a section under a "Handoffs" heading; a failed call appends the stage summaries verbatim, so the document is never silently missing a task.

### F2. Fold budget and staging (sonnet)

`services/docs.ts` staging renders the umbrella's plan document under a 24,000 character budget, folding the oldest handoffs to one line each first and never folding the plan section.
`runner/prompts.ts` adds one sentence to the working rules: siblings' handoffs are in the document, and the run should not redo what a handoff says is done.

### F3. Export (haiku)

`services/portability/taskExport.ts` carries the appended sections with the plan document, and the import restores them; a test proves the round trip.

Tests: a concluded child appends a section; a failing agent appends the summaries verbatim; eleven handoffs of 1,500 characters fold from the oldest until the render fits; a plain task's staging is unchanged.

### Exit criterion

Two children of one umbrella run one after the other with the fake agent; the second run's prompt names the first's handoff, and its `context_chars` grows by no more than the handoff's length.

## Chunk G - Front doors, exceptions, feature page, seeds, and the shipped summary

### G1. Develop this feature (sonnet)

The Whiteboard gains "Develop this feature" beside "Break down into tasks", and the breakdown review dialog gains "Confirm and develop": it lands the batch, sets the umbrella's Autopilot flag on, marks the children `ready`, and shows the board with the feature card in view.
The New task dialog's review step gains "Develop as a feature" beside "Create": it opens a plan session seeded with the drafted ticket and runs the same breakdown and review, so the feature has a Whiteboard to return to.
When the project's control is Paused, either button asks once whether to also turn Auto-run on.

### G2. Exceptions queue and feature page (sonnet)

The toolbar badge row shows one "N need you" count summing parked tasks, pending proposals, open gates, and open questions across driven tasks; pressing it filters the board.
A parked card says why in one line and its page opens on the decision that parked it.
The umbrella's page gets a "Feature" section above its docs: the plan document, children with PRs and states in dependency order, decisions, and budget spent.

### G3. Decisions list and Reopen (sonnet)

Migration `0065-decisions-reopened` adds `reopened_at TEXT NULL` to `decisions`.
The task timeline renders decision rows with the agent, the verdict, and the reasoning folded under a "why" toggle, with a Reopen action on a gate or question decision that reverts it to the pending question for a person.
The umbrella page lists every decision across its children, including `merge` and `proposal` kinds from Chunks C and E.

### G4. Seed update (haiku for the sweep, sonnet for the migration)

`workflowSeeds.ts` gains a `builtin_workflows_migrated_v14` entry (the current key is v13) that sets `gate: agent` on the built-in stages question 8 names, on projects whose copy of the seed is unmodified, and leaves every edited workflow alone.
The seed YAML files change to match for new projects.

### G5. Feature-shipped summary and notification (sonnet)

Migration `0066-tasks-shipped-at` adds `shipped_at TEXT NULL` to `tasks`, so the summary fires once.
When the umbrella's status trigger sets it `done`, Friday posts a summary comment (each child, its PR, its decision count) and one push notification through `push.notifyProject`, "Feature X shipped: N pull requests merged into the base branch".
A parked child sends "Feature X needs you: task Y parked because Z" once per park, and no summary appears until the last child settles.
`pr-watch.ts` today pushes only per merged task; the per-task push stays.

Tests: each front door creates the umbrella with the flag on; the queue count and filter; Reopen restores the question; the v14 seed migration touches only unmodified copies; the summary fires once.

### Exit criterion

"The flow we want" steps 1 to 8 hold in unit and web tests with the fake agent, and with Autopilot off every stop is a visible question on the board.

## Chunk H - Sandbox end-to-end pass (session model)

The whole flow, run in a real browser against a second instance on port 4620, never 4520, with a copy of the live database and three throwaway repositories whose base branch is set in project settings, following the recipe in the dashboard program's memory.
No run is staged as `running`, because a copied `running` run makes the sandbox spawn a real agent at boot; stage runs as `waiting`, and set `auto_run` to 0 in the copy.
Cover: a plan, a feature developed with "Confirm and develop", one proposed task accepted by the counter agent, one gate approved, one question answered, one parked task resumed by hand, an auto-merge with each merge method, the breaker tripping, and the shipped notification.
Be picky about the UI: the three-way control, the badges, and the panels get a pixel-level look.
Findings are fixed and recorded under Status.

### Exit criterion

"The flow we want" holds step by step on the sandbox with Autopilot on, and with Autopilot off every stop is a visible question on the board.

## Risks

- **The counter agent as rubber stamp.**
  A gate agent that approves everything is worse than no gate.
  Its prompt is adversarial ("find the reason not to"), its verdicts are reviewed in the sandbox pass against deliberately bad plans, and the decision rows make a pattern of blind approvals visible.
- **Auto-merge without CI.**
  With CI removed, the merge agent and the check loops are the only guard before a merge into the base branch.
  The mechanical conditions run before the agent, the squash method keeps each task one revert away, and auto-merge defaults off.
- **Prompt budget.**
  The plan document with handoffs is another block in every child's prompt.
  The 24,000 character budget, the fold rule, and `context_chars` keep it measured; if it crowds out memory, the budget comes down, not the memory.
- **Racing the base branch.**
  Two tasks merging in the same minute can both pass their merge decision against the same base.
  The per-project merge lock serialises the merges, the fresh-base fetch of Chunk A brings each dependent up to date, and the scheduler's running-overlap rule keeps same-file tasks apart.
- **GitHub without a route.**
  Token-bearing GitHub calls carry no timeout today.
  Every call this plan adds goes through one wrapper with a timeout, and a timeout is a park, never a hang.
- **Recovery.**
  The pending-row-then-settle pattern and `recoverPendingDecisions()` already cover a counter-agent call in flight at restart; `counter_merge` and `counter_proposals` reuse them.
- **Proposals that snowball.**
  The per-stage cap, the umbrella ceiling, and the duplicate check bound it; the breaker catches a project that keeps parking.
- **Three switches.**
  Task, umbrella, and project flags can disagree.
  `isDriving()` is the only reader, its rule is one sentence, and the card and the toolbar say which level is in force.
- **Branch conflicts.**
  See "How the work is run" for the two branches expected to conflict.

## After this plan

- A post-merge check stage that opens a fix task on failure, once a check source exists on the base branch.
- Reading CI on a PR, if CI returns to the repository.
- Cost per feature on the Dashboard, from the decision and usage rows.

## Status

Update this section as steps land.

- 2026-09-06: plan written against `main` at 399412f; nothing built yet.
- 2026-09-30: refreshed 2026-09-30 against main ffbe763; Phase 1 (via plan-docs) and Phase 3 (per-task) built; chunks A-H remain.
- 2026-09-30: chunks A to H built on `friday/autopilot-2` and verified on a sandbox (Develop this feature, counter-agent gates, handoffs, auto-merge parking without a remote, Reopen, shipped summary); proposals and the breaker are covered by unit tests only, since the sandbox run raised no proposal and no real failures.
  The breakdown review dialog gains "Confirm and develop" (`develop` on the batch route), reached from the Whiteboard's "Develop this feature", the New Task dialog's "Develop as a feature" (`POST /projects/:id/plan/from-ticket`), and a plan document's Break down.
  The board carries "N need you" (`BoardData.needYou`), the umbrella page a Feature section (`GET /tasks/:id/feature`), and a decision can be reopened (`0065-decisions-reopened-at`).
  A feature's last child done posts one summary and one push (`0066-tasks-shipped-at`).
  The seed update to `agent` gates is its own once-only step (`applyAgentGates`, key `builtin_workflow_agent_gates_v1`) rather than a v14 of the wholesale migration, so an edited builtin keeps its edits.
