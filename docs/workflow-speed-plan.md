# Workflow Speed Plan

Why a Feature run takes 45 to 100 minutes and 8 to 10 dollars, measured on the live instance on 2026-09-06, and the ordered changes that bring it down.
Every number below comes from `data/friday.db` (runs 112 to 141) and the stage transcripts under `data/runs/`.

## Where the time goes

Feature runs 139 and 140, wall clock per stage:

| Stage             | Run 139 | Run 140 | Model                    |
| ----------------- | ------- | ------- | ------------------------ |
| Plan              | 3 min   | 2 min   | opus, human gate         |
| Implement + judge | 13 min  | 23 min  | sonnet, opus judge       |
| Test              | 3 min   | 3 min   | sonnet                   |
| Verify in browser | 68 min  | 35 min  | sonnet, `friday-e2e run` |
| Self-review       | 8 min   | 6 min   | sonnet                   |
| Sync with main    | 6 min   | 3 min   | sonnet                   |
| Reflection + post-mortem | 4.5 min | 4.5 min | haiku, after the run |

Bugfix runs show the same shape: 18 to 77 minutes, most of it in the fix stage's two opus judge rounds and the verify stage.

### 1. The browser verify stage runs every flow in the repository, not the task's flow

`friday-e2e run` with no argument executes every spec under `e2e/friday/` ([run.mjs:30](../packages/e2e/bin/run.mjs#L30)).
The stage's check command is exactly that bare form ([feature.yaml](../packages/server/seed-workflows/feature.yaml)), so the loop is green only when every pre-existing flow passes too.

In run 139 the worker invoked `friday-e2e run` 30 times across three sessions, and 16 of them reported a failure.
Only 5 of those failures were in the task's own flow.
The rest were "Writing a manual entry to memory from the Memory page" (8), "Profile button opens a dropdown" (3), and "Refine with AI and insert" (1), none of which the task touched.
Run 140 shows the same: 15 invocations, 12 failures in flows the task did not change.
Each invocation takes 1 to 2.5 minutes because it boots the product and drives all five flows, so the worker spent the better part of an hour re-running other people's flows and debugging a port collision.
The middle session of run 139 hit the 30 minute stage timeout mid-run.

Runs 139 and 140 also overlapped (06:07 to 07:49 and 06:10 to 07:26) on one Windows machine, each with its own product instance and Playwright, which makes every flow slower and flakier.

### 2. Two reviews of the same diff

The implement stage's opus judge reads the full diff and runs the checks (5 to 6 minutes, about 0.9 dollars).
The Self-review stage then reads the same diff again with sonnet (6 to 8 minutes).
In runs 136 to 140 the judge passed on round one every time and the self-review found nothing the judge had not, so the second pass is pure overhead.

### 3. The objective check is missing, so the model check runs first

The schema already supports `check.command` before `check.judge`, with the rule that a judge only ever sees a green build.
The Feature and Bugfix seeds only set a judge.
Type errors and failing tests therefore reach opus, which spends a round pointing them out instead of a shell doing it for free.

### 4. The Test stage is a separate session for work the implementer already did

The Test stage (3 minutes, 8 turns) boots a fresh session, re-reads the repository and reruns the suite.
The implementer already ran the suite and wrote the tests in both runs.
The stage's only unique output is the evidence text, which the implement stage can attach itself.

### 5. Every stage starts cold

Each stage is a new session that re-discovers the repository.
The implement session in run 139 read 4.7 million cached input tokens over 93 turns, and the verify sessions read 7 million.
The summary of the previous stage is capped at 600 characters, so the next stage has to rebuild what it needs by reading files.

### 6. The prompt carries text the stage cannot use

A stage prompt is about 14,000 characters.
The parts a stage rarely needs:

- The memory block (2,300 chars) and the lessons block (2,300 chars) are selected by category, but every stage still gets both even when the stage has no code to change (sync, verify).
- The verify instructions (2,200 chars) include the Android device API even when `FRIDAY_APP_KIND` is `web`.
- "Earlier stages of this run" repeats every prior summary at 600 characters each, so the sync stage reads five of them.
- The protocol block (1,600 chars) is repeated to the judge, which only ever emits one marker.

This is a cost and attention issue rather than a wall-clock one.
The transcripts show the workers spending turns on things the prompt told them about (for example, the verify worker grepped the sandbox's lessons file), which is the "too much information" symptom.

## Changes, in order of payoff

Each change has an exit criterion.
A change is not done until its criterion holds on a real run.

### Phase 1 - Verify only what the task changed

Files: `packages/e2e/bin/run.mjs`, `packages/server/seed-workflows/feature.yaml`, `workflowSeeds.ts` (migration v7).

1. Give `friday-e2e run` a `--changed` flag that runs only the specs added or modified on the branch against the base branch (`git diff --name-only <base>...HEAD -- e2e/friday`), falling back to the spec named on the command line.
   The base branch is already in the run environment; pass it as `FRIDAY_BASE_BRANCH` from `appUnderTest`.
2. Make the verify stage's check command `friday-e2e run --changed`, and tell the worker in its instructions to run the same.
3. Keep the full suite as a separate, optional objective check on the sync stage for repositories that want it, off by default.
4. Cap the stage at 20 minutes and `rounds: 1`, since the flow either proves the change or it does not.

Exit criterion: a Feature run's verify stage finishes in under 10 minutes on a task with one new flow, and no failure in an unrelated flow blocks it.

### Phase 2 - One review, and the free check first

Files: `feature.yaml`, `bugfix.yaml`, `cross-repo.yaml`, `refactor.yaml`, `workflowSeeds.ts` (same migration).

1. Add `check.command` to the implement and fix stages: `npm run typecheck && npm test` where the repository has them, otherwise leave it unset.
   The runner already sends red output straight back to the worker without a model call.
2. Reduce the judge to `rounds: 1` with `onExhausted: human`.
   One opus verdict is enough when the build is already green; a second round is where Bugfix runs spend 5 to 10 minutes today.
3. Remove the Self-review stage from Feature and Bugfix.
   The judge has already reviewed the diff, and the PR is the human review.
4. Fold the Test stage into implement: the implement instructions already ask for tests, so add "attach the test command and its final result lines as evidence" and drop the stage.

Exit criterion: Feature has four stages (plan, implement, verify, sync), Bugfix has four (reproduce, fix, verify, sync), and a run with a green judge on round one spends no model call on a second review.

### Phase 3 - Warm hand-off between stages

Files: `packages/server/src/services/runner/prompts.ts`, `stage.ts`, `workflow-schema.ts`.

1. Raise the "Earlier stages" summary cap from 600 to 1,500 characters for the immediately preceding stage only, and keep 300 for older ones.
   The plan stage's summary is the implementer's brief, and 600 characters truncates it.
2. Let a stage declare `continueSession: true` to resume the previous stage's session instead of starting cold.
   Use it for verify after implement in Feature, so the worker already knows the files it changed and the selectors it added.
   The runner already has the resume path (check rounds and rate-limit back-offs use it), so this is a one-line change in `runWorker` plus the schema field.
3. Move reflection and the post-mortem off the run's critical path: mark the run done when sync finishes and let `learning.settleRun` run detached, so the board shows the PR 4 minutes earlier.

Exit criterion: the verify stage's first `friday-e2e run` happens within 2 minutes of the stage starting, and the run's `finished_at` precedes the reflection session's start.

### Phase 4 - Trim what each stage is told

Files: `prompts.ts`, `feature.yaml`, `memorySelect.ts`, `learning/ranking.ts`.

1. Skip the memory and lessons blocks for stages whose `memory.categories` is empty; set it empty on sync and verify in the seeds.
2. Split the verify instructions into a web paragraph and an Android paragraph and include only the one matching the app kind.
   The stage prompt is built at spawn time when `FRIDAY_APP_KIND` is already known.
3. Drop the protocol block's evidence and question rules from the judge prompt; the judge has its own single marker.
4. Lower `INJECT_BUDGET_CHARS` for lessons from its current value to 1,200 and `CATEGORY_MAX_PER_PROMPT` from 3 to 2, since a lesson the stage cannot act on is noise.

Exit criterion: `context_chars` per stage on a Feature run drops below 9,000 with no regression in the judge's pass rate over ten runs.

### Phase 5 - Do not let two runs verify at once

File: `packages/server/src/services/runner/lifecycle.ts` or wherever the run scheduler admits work.

1. Add a project-level semaphore of one for stages with `app: true`.
   A second run reaching its verify stage waits with a note ("waiting for run #139's browser verify to finish") instead of booting a second product and a second Playwright on the same machine.

Exit criterion: two Feature runs started together never have overlapping verify stages, and their combined verify time is lower than today's.

## What the human sees

The activity feed shows every tool call of every stage.
For a run with 300 tool calls that is more than a person reads.
Once the stages above are trimmed the feed is shorter by itself, but the Runs tab should also collapse tool events under each stage by default and show only stage results, check verdicts, notes, and questions expanded.
That is a web change in `pages/task/Transcript.tsx` and belongs after Phase 2, when the stage list is final.

## Expected result

| Workflow | Today            | After phases 1 and 2 | After all phases |
| -------- | ---------------- | -------------------- | ---------------- |
| Feature  | 45 to 100 min    | 25 to 35 min         | 15 to 25 min     |
| Bugfix   | 18 to 77 min     | 15 to 30 min         | 10 to 20 min     |
| Quickfix | 2 to 10 min      | unchanged            | unchanged        |

Cost per Feature run should roughly halve, since the verify stage's repeated full-suite runs and the second review are where the tokens go.

## Decisions made while building

- Sync stages keep their memory and lessons.
  They are already filtered to the git category, and merge-conflict lessons are exactly what a sync stage needs, so Phase 4 step 1 applies to the browser verify stage only.
- The Feature verify stage resumes the implement session (`continueSession: true`), so it inherits memory from that session and declares `memory: { categories: [] }`.
- An explicitly empty `memory.categories` list now survives normalization and means "no memory and no lessons"; a list of only unknown names still falls back to the derived default.
- Bugfix drops its Verify stage as well as Self-review, because the fix stage's command check runs the whole suite and its prompt asks for the reproduction's output as evidence.
- Refactor's command check is typecheck only, since that workflow allows a suite that was already red before the refactor.
- The judge never received the worker protocol block; the trim there is that it no longer gets the lessons block.
- `continueSession` only resumes when the previous stage finished done, has a session, and ran on the same model.
- Reflection stays on the critical path (Phase 3 step 3 was built, reviewed, and dropped).
  Marking the run done before reflection lets follow-ups and the PR-merge cleanup reuse or delete the worktree while reflection is still reading it, and the saving was under two minutes.
- A command check whose npm script is missing, or that runs in a worktree without a package.json, is skipped with a note instead of failing the round, so a repository without those scripts is not parked on a human every run.

## Status

- 2026-09-06: measured, plan written.
- 2026-09-06: phases 1 to 5 and the transcript collapse built on branch friday/workflow-speed (worktree Friday-workflow-speed); not yet merged, not yet observed on a live run.
