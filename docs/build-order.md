# Friday build order

Thirteen requested features, ordered by what unlocks what.
Six of them are already built or half-built in the code today, so this starts with what is true now rather than with a wish list.

## Four findings that change the ask

**PR merged moves a task to Done, already.**
`services/pr-watch.ts` sweeps every 90 seconds: any task sitting in review whose PR has merged is marked done, commented on, and its worktree cleaned.
If that has not been firing, the cause is almost certainly that it shells out to `gh` and, until the per-project account landed, used whichever account `gh` had active rather than the project's.
This is a thing to verify, not to build.

**Stopping a running task works.**
`POST /api/runs/:id/cancel` exists and is wired to an Abort run control on the board's run strip and on the ticket.
The gap is that it cannot be found, so this is a placement fix rather than a feature.

**A plan already breaks down into several tasks.**
The whiteboard's breakdown emits `FRIDAY_PLAN_TASKS {"tasks":[...]}` and creates several tickets at once.
What it does not do is assign a repo per task, so every ticket lands on the project default.
That is the real gap for a plan spanning several repos, and it is a much smaller job than building breakdown from scratch.

**Comments already steer the agent.**
`services/runner.ts:204` injects the last five human comments into every stage prompt, silently, whether or not they were meant for the agent.
That is why discussion feels like it leaks into runs.
A banner saying "the AI will not use this" would be false until that injection changes.

## Every ask, and where it stands

| # | Ask | State today | Phase |
|---|-----|-------------|-------|
| 1 | Export a whole project | not built | 5 |
| 2 | Export and import a single task | not built | 5 |
| 3 | Many tasks from a plan, across repos | half built | 4 |
| 4 | Edit a plan mid-run, rerun one stage | gate only | 1 |
| 5 | Discussion tab, AI answers there, `@friday` steers | wrong today | 0 |
| 6 | Stop one running task | works | 1, placement |
| 7 | Add points to a task mid-run | post-run only | 1 |
| 8 | Opus plans, Sonnet executes | all Sonnet | 0 |
| 9 | More builtin workflows | four exist | 6 |
| 10 | Attach images and PDFs to drafts and plans | not built | 2 |
| 11 | Evidence on review, linked from the PR | not built | 3 |
| 12 | PR merged moves the task to Done | works | 0, verify |
| 13 | Done shows Undo, not Fix conflicts | not built | 0 |

"Allow me to import it and use it", from the third point, is the import half of ask 2 and is planned there.

## Why this order

Attachments (10), evidence (11), task export (2) and project export (1) all need the same thing Friday has never had: somewhere to put a file that belongs to a task.
Building that once means each of those four becomes a thin feature instead of a storage project, and every export then walks the same table.

Separately, editing a plan mid-run (4), amending a running task (7) and stopping one (6) are three faces of one missing idea: a run you can talk to while it is running.
Today a run is a sealed pipeline between its gates.
Phase 1 gives it an inbox the runner drains at each stage boundary, and all three fall out of it.

So: corrections first, because they are small and one of them is a live falsehood; then run control; then the file store and its consumers; then portability, which depends on everything above being stored somewhere; then the new workflows, written last so they can use the evidence conventions from the start.

## Phase 0 - corrections and small truths (DONE)

Nothing here depends on anything else, and ask 5 is fixing something that currently misleads.

### Discussion moves to its own tab, where the AI is a participant

A Discussion tab beside Overview, Plans, Runs and Activity, carrying the existing comment thread under a banner: "Agents answer here. Comments starting `@friday` are also sent to the running run."

The tab does two separate jobs, and keeping them separate is the whole point.

**Talking to the AI about the task.**
The thread has an agent in it that can be asked anything about this task and replies as a comment: why a plan chose what it chose, what a stage actually did, what a file does.
It runs read-only, with the task, its plan versions and its diff as context, in the project folder, and it changes nothing.
This is close to what `services/chat.ts` already does, so it reuses that shape: one Claude session per task discussion, resumed by id, `READONLY_TOOLS` only, replies stored as comments with their own kind so they are visually distinct from both human comments and Friday's run summaries.

**Steering a run.**
Separately, a comment whose text starts with `@friday` is fed to the running run as an intervention.
The blanket five-comment injection at `runner.ts:204` goes, replaced by a filter on that prefix, so nothing reaches a run unless it was addressed there.
A comment that was sent gets a visible badge in the thread, so the record shows what influenced a run and what did not.

Friday's own run summaries stay where they are, because they are the history of what happened.

Files: `services/runner.ts`, `services/discussion.ts` (new), `routes/tasks.ts`, `pages/TaskModal.tsx`.

Verified by: asking the thread why a plan made a choice and getting a grounded answer with no run started; then two comments on a running task, one plain and one `@friday`, with only the second appearing in the stage prompt under `data/runs/`.

### Opus plans, Sonnet executes

Change the four seed workflows so plan-shaped stages run Opus and implement, test, review and sync run Sonnet.

Workflows are copied per project at creation, so changing the seeds alone would leave Demo, Friday AI, Nexus By MAS and Cloxy on Sonnet everywhere.
The migration therefore rewrites every builtin-sourced workflow in every existing project, hand-edited stages included.
That is deliberate and it is destructive in one known place: the Friday AI project's Feature workflow currently has Plan on Fable and Implement on Opus, and the migration will overwrite both.
Custom workflows, meaning any whose `source` is not a builtin, are left alone.

Because it overwrites, the migration runs once, is keyed by a settings flag so a restart cannot repeat it, and writes the previous definition of every workflow it touches into the run log before changing it, so anything valuable can be put back by hand.

Files: `seed-workflows/*.yaml`, `routes/workflows.ts`, a `db.ts` migration.

### Done rows offer Undo, not Fix conflicts

Drop Fix conflicts from the Done dialog and add Move back to review, which returns the task to `review` and revives its worktree from the branch.
Fix conflicts stays on the review inbox and on the ticket, where the task is actually still in play.
The existing reopen path already does most of this.

Files: `pages/Board.tsx` (DoneRow), `routes/tasks.ts` (finish).

### Confirm the merge sweep fires

No code expected.
Open a PR from a task, merge it, and watch the task flip to Done within 90 seconds.
If it does not, the sweep is failing silently per task, and the one change worth making is to put that failure on the task's Activity timeline instead of swallowing it.

Files: `services/pr-watch.ts`.

## Phase 1 - a run you can talk to (DONE)

Three asks, one mechanism: a per-run inbox the runner drains between stages.

### Run interventions

A `run_interventions` table: `run_id`, `kind` (`amend`, `steer`, `replan`), body, status, who, when.
The runner checks it at each stage boundary, where it is already safe to touch the worktree, and applies what it finds before starting the next stage.
Nothing interrupts a stage mid-flight; that is what Abort is for.

Files: `db.ts`, `services/runner.ts` (stage loop), `routes/runs.ts`.

### Add points to a task while it runs

An "Add to this task" box on a running ticket.
What is typed is appended to the spec, and Friday then asks which way to apply it rather than guessing, showing for the run as it actually stands which stages each choice would rerun.

- Replan: re-enter the plan stage with the amendment and the current plan as context, write a new plan version, then rerun everything downstream of it.
- Append: fold the text into the brief the current and later stages read; nothing reruns, and the ticket notes that the plan of record is now behind the work.

The choice is recorded on the Activity timeline, so a task's history says whether a change was planned or patched in.
The prompt only appears when the run is past its plan stage, because before that there is nothing to decide and the points simply join the plan being written.

Files: `services/runner.ts`, `pages/TaskModal.tsx`.

Verified by: adding a point during Implement, choosing Replan, and seeing plan v2 plus Implement rerun, with Test and Review not run twice.

### Edit a plan any time, and rerun one stage

Two changes.
Plan editing is currently gated on `runWaiting && !current.answer`, and that opens up so any plan version can be edited or replaced, writing a new version and logging it.

Every row in the Runs tab gains "Rerun from here", which resets that stage **and every stage after it** to pending and restarts the loop on the same branch and worktree, leaving earlier stages' work in place.
Downstream stages always rerun rather than being left as they were, because a Test that passed against an implementation you have just replaced is worse than no result at all: it reads as a green tick for code that no longer exists.
The button names what it will do, listing the stages about to rerun, so it is never a surprise.

Files: `services/runner.ts`, `pages/TaskModal.tsx` (PlansTab, TechnicalTab).

Verified by: rewriting a plan after its gate has passed, rerunning Implement alone, and confirming the branch keeps its earlier commits.

### Abort where it can be seen

Placement only.
"Stop this task" moves onto the running ticket's header and the board card, next to the live stage indicator, instead of living only in the run strip.

Files: `pages/TaskModal.tsx`, `pages/Board.tsx`.

## Phase 2 - files as input (DONE)

Built once here, spent by Phases 3 and 5.

### Attachment storage

Files land in `data/attachments/` keyed by SHA-256, so the same screenshot pasted twice costs one copy.
An `attachments` table records owner kind and id (task, plan session, draft, run), filename, mime type, size and uploader.
Upload is a plain multipart route with a size ceiling and an allow-list: images, PDFs, plain text.

Files: `services/attachments.ts`, `routes/attachments.ts`, `db.ts`.

### Attach to drafts and to plans

A drop zone on the new-task form and on the whiteboard composer: paste, drag, or pick.
Agents receive them as paths rather than bytes.
The files are staged into the session's working directory and named in the prompt, so Claude's own Read tool opens them, which is how images and PDFs already work best with the CLI and costs no protocol of our own.
A file reference is the same mechanism pointed at a path already inside a repo.

Files: `pages/Board.tsx`, `pages/PlanMode.tsx`, `services/improve.ts`, `services/planMode.ts`.

Verified by: attaching a screenshot of a bug to a draft and seeing the generated spec describe what is in the image.

## Phase 3 - evidence as output (DONE)

Needs Phase 2's storage, and changes what In Review means.

### Agents hand back evidence

A third marker alongside the two Friday already speaks: `FRIDAY_EVIDENCE {"title":...,"path":...,"kind":"screenshot|output|log"}`.
A stage that emits it has its file collected into the task's attachments as evidence.
Test and review stages get prompt text requiring it, so a test stage that ran nothing and shows nothing says so rather than passing quietly.

Files: `services/runner.ts` (markers), `seed-workflows/*.yaml`.

### An Evidence panel on the ticket

Evidence renders on the ticket when a task reaches review: thumbnails for images, fenced blocks for command output.
Evidence can be added by hand, and anything an agent got wrong can be deleted.

Files: `pages/TaskModal.tsx`.

### The pull request points back at the evidence

Evidence stays in Friday, so nothing is committed and no screenshots enter the repos' history.
The PR body gains an Evidence section listing what was captured, with a link back to the Friday task.

This is the reversible half of the choice.
If it later needs to be visible on GitHub itself, the upgrade is to commit the files to the branch under `.friday/evidence/` and swap the list for inline `raw.githubusercontent.com` images, which GitHub renders where relative paths do not.
The capture and storage built here does not change, only the finalize step.
Worth revisiting once someone outside this machine needs to review a PR.

Files: `services/runner.ts` (finalize).

Verified by: a PR whose description lists the captured evidence and links to the ticket, with `git log` on the branch showing no evidence files.

## Phase 4 - one plan, many repos (DONE)

Small, and independent of Phases 2 and 3.

### A repo per task, and a review step before anything is created

The breakdown prompt gains the project's repo list and emits `repo` and `workflow` per task, matched back by name.
The result no longer creates tickets immediately: it opens a review table (title, repo, workflow, priority, all editable, rows removable) and "Create N tasks" commits them.
Dependencies between tasks map to the existing parent and subtask link, so a plan that must land in one repo before another says so on the board.

Files: `services/planMode.ts` (breakdownPrompt), `pages/PlanMode.tsx`.

Verified by: a plan touching three of the Cloxy repos producing three tickets, each already pointing at the right one.

## Phase 5 - taking work elsewhere (DONE)

Last, because a useful export has to include attachments, evidence and plan versions, all of which arrive above.

### A task as a file

Export writes `<prefix>-12.friday-task.zip`: a `task.json` holding the spec, priority, labels, subtasks, plan versions, an evidence and attachment manifest, and run history as metadata, never tokens or transcripts, plus the blobs themselves.
Import into any project shows what it will create and asks for repo and workflow to be mapped by name, since ids mean nothing across instances.
Round-tripping into the same project creates a copy rather than silently overwriting.

Files: `services/portability.ts`, `routes/tasks.ts`, `pages/TaskModal.tsx`.

### A project as an archive

The same walker, one level up: project settings, labels, workflows as YAML, every task with its plans and evidence, the three memory tiers as files, and lessons learned.
Repos are recorded as references (remote URL, default branch, current commit) rather than contents, so a project export stays measured in megabytes.

Open question, not needed until this phase: an "Include repo history" option would add `git bundle` per repo for a genuinely self-contained archive.
It will be large, so the recommendation is references by default and history behind an explicit tick.

Files: `services/portability.ts`, `routes/projects.ts`, `pages/ProjectSettings.tsx`.

Verified by: exporting Cloxy, importing it into a scratch Friday instance, and finding the board, memory and plans intact with the repos asking to be re-cloned.

## Phase 6 - more ways to start work (DONE)

Written last so the new workflows can use evidence, amendments and per-stage rerun from the start.

Today there are four: Feature, Feature (Parallel), Bugfix, Quickfix.
These four are the ones chosen, each with a genuinely different shape rather than padding the list.

- **Investigate** - read-only, no branch, no PR. Produces a written answer and a recommendation. The right tool for "why is this slow" or "what would it take to add X" before any code is written.
- **Dependency upgrade** - bump, build, run the suite, read the changelog for breaking changes, report what it could not resolve. Mechanical and frequent, and mas-mobile already has Kotlin 2.0.0 and six KGP plugins flagged as future build failures waiting for exactly this.
- **Refactor** - behaviour must not change, so the test suite runs before and after and the evidence is the two runs matching.
- **Release prep** - changelog from merged PRs, version bump, tag. Fits how desktop releases are already cut by pushing a tag.

A fifth, Test coverage, was considered and dropped.

Each ships as a seed YAML with Opus planning and Sonnet executing, per Phase 0.
Investigate is the one that needs a schema change rather than just a new file: it has no branch, no worktree and no PR, so `finalize` needs a mode that writes the answer to the ticket and stops.

Files: `seed-workflows/`.

## Phase 7 - talking to a run while it runs (DONE)

Phase 1 gave a run an inbox the runner drains at each stage boundary: "Add to this task" amends the spec, and Replan or Append decide whether that rewrites the plan.
That is the right tool for changing what the work is.
It is the wrong tool for the smaller, more frequent thing: telling the agent something while it is mid-stage, without touching the spec at all.

### A composer under the run's transcript

The Runs tab gains a message box directly under the live transcript, next to Cancel run rather than buried in the sidebar.
It posts to `POST /runs/:id/messages`, a new table (`run_messages`) alongside `run_interventions`, and lands the same way interventions do today: queued, and delivered at the next stage boundary, because reaching a running agent's stdin mid-turn is not wired up yet.
`GET /runs/:id/intervention-options` grows `live`, `live_role`, `roles` and `not_live_reason`, so the UI can eventually tell a genuinely live handle apart from a queued one without guessing.

Files: `db.ts`, `services/runner.ts` (`sendToRun`, `listRunMessages`, `cancelRunMessage`), `routes/runs.ts`, `pages/TaskModal.tsx`.

### Parallel stage roles get a target

A parallel stage runs up to three named agents at once: an implementer who owns the branch, a read-only verifier in the same directory, and a test-writer in its own worktree.
The composer shows a role picker only when the current stage actually declared more than one, reading `StageState.roles` the same way the Runs tab already labels each role's own line.
The implementer is the default target, because it owns the branch and is authoritative on behaviour.
A message to the verifier is advisory by construction, since it cannot change anything; the picker's help text says so rather than blocking the send.
The server enforces the same rule: a role has to be one the current stage actually declared, not merely a role that exists somewhere in the workflow.

Files: `services/runner.ts` (`sendToRun`'s role guard), `pages/TaskModal.tsx` (`Composer`).

### One entry point from the board

The run strip's live action line becomes a button: clicking it opens the task on the Runs tab with the composer already focused, rather than adding a second box to type into on the board itself.
One input for a run, in one place.

Files: `pages/Board.tsx` (`RunStrip`, `openTask`), `pages/TaskModal.tsx`.

### Corrected copy

The Discussion tab's banner and the discussion agent's own prompt both used to point at "Add to this task" as the way to reach a running stage, which is the slower, spec-amending path and was never really the promise being described.
Both now say plainly that the discussion thread changes nothing and never reaches a run, and point at the composer for actually steering one.

Files: `pages/TaskModal.tsx` (`DiscussionTab`), `services/discussion.ts`.

Verified by: sending a message to the verifier of a running parallel stage, then sending the same role to a plain stage and watching it get refused.
Also verified by clicking a run strip's live line and landing on the Runs tab with the message box already focused.

## Decisions taken

- **The Discussion tab has an AI in it.** It answers questions about the task read-only and never reaches a run; steering a live one is the composer's job, on the Runs tab. One tab, one banner, one job.
- **Mid-run amendments ask before acting.** Friday shows what Replan and Append would each rerun, and the choice lands on the Activity timeline.
- **Rerunning a stage reruns everything after it.** A downstream result computed against replaced work is worse than no result, so it is never left standing.
- **Every existing project is migrated to Opus planning**, hand-edited stages included. This overwrites the Friday AI project's Fable plan stage and its Opus implement stage. The migration logs each previous definition before overwriting it.
- **Evidence stays inside Friday.** Nothing committed to the repos; the PR lists what was captured and links to the ticket. Reversible later without redoing the capture work.
- **Phase 6 ships four workflows**: Investigate, Dependency upgrade, Refactor, Release prep. Test coverage was dropped.
- **Build in the written order.** 0 to 7, no reshuffling.
- **Phase 7 queues rather than interrupts.** A message to a running stage lands at the next boundary, the same way an intervention does, because reaching a live agent's stdin mid-turn is a separate piece of work the `live`/`live_role` fields are already shaped for, not yet wired up.

## Decisions still open

- **Does a project export carry repo history?** Not needed until Phase 5. Recommendation: references by default, full history behind an explicit tick.
