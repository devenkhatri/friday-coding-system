# Friday task page plan: one thread, one box

An assessment of what a person sees when they click a task in Friday as of 2026-09-06 (`main` at af10c1f), and an ordered plan to turn that page into a conversation a non-technical person can drive.
The plan ships as stacked pull requests on one branch, each green on its own, foundation first.

## Where the page stands

A click on a task opens a 1160 px dialog with a header, six tabs, and a 252 px properties rail.

| Tab | What it holds |
|---|---|
| Overview | An open question card, then the whole live session (run header, "what the agent was asked", live frame, the monospace transcript, a three-mode composer), then Attached, Spec (Preview/Raw toggle, Edit, History), Updates (with Mark as folded), a second copy of the composer when no run is live, Subtasks, Ticket order |
| Evidence | Stage summaries, storyboards with baseline pinning and Compare, Re-verify, and a "Request changes" composer |
| Discussion | Team comments, the read-only `@friday` agent, a comment composer, and 205 run-log comments written by Friday |
| Plans | Plan versions in a side list, overview or full plan, a Markdown editor, the Approve / Request changes / Abort card |
| Runs | A Launch box, a run selector, every stage with its model badge, check rounds, findings and "Rerun from here", branch and PR, a second copy of the transcript, a third copy of the composer, the diff, Approve / Send back |
| Activity | The audit log |

The rail holds Status (with Approve / Send back / Rerun), the PR link, Priority, Assignee, Due date, Labels, Workflow, Repositories, and Delete.

Counting the ways to act on one task:

- Seven places to type words to Friday: the Overview composer (three modes: Message the agent, Add to the spec, Quick change), the question card's note, Evidence's Request changes, Discussion's comment box, the plan editor, the Runs composer, and the spec editor.
  Each has different semantics, and the page never says which one a person should use.
- Three places to approve (rail, Runs tab, Plans card), three to start (header, Runs tab, rail), two to stop (header, Runs tab), two transcripts, and three question cards (Overview, Plans, and the board strip).
- The page is organised by mechanism (runs, plans, evidence, discussion, activity), not by the story of the work.
  To answer "what did Friday do and what does it need from me" a person reads across four tabs.

### What the live instance says

Read-only, from a snapshot of the live database on 2026-09-06: 90 tasks, 135 runs, nearly all in the Friday AI project, so mostly one experienced user.

| Signal | Value |
|---|---|
| Messages sent to a live agent ("Message the agent") | 0 |
| Additions to the spec during a run (interventions) | 0 |
| Quick changes after a run | 30 (26 applied, 4 failed) |
| Questions answered | 92, median 3 minutes after being asked |
| Plan gates, and how many were approved without a change | 59, 57 |
| Failure questions ("stage failed, retry?"), and how many chose Retry | 24, 24 |
| Free-form questions from an agent | 8 |
| Team comments, and how many tasks have one | 6, 5 |
| `@friday` questions in Discussion | 0 |
| Run-log comments written by Friday | 205 |
| Tasks whose spec was edited after creation | 0 of 90 |
| Updates added by hand, and updates ever folded | 1, 0 |
| Subtasks, dependencies, labels, due dates | 0 |
| Tasks with two or more runs, and reruns from a stage | 28, 4 |
| Median run, and the slowest tenth | 21 minutes, 76 minutes or more |
| Median time from PR opened to approved | 14 minutes |
| Evidence files attached by runs | 439 |
| Runs that opened a PR | 114 of 135 |

Three things follow.

1. People do not sit and watch.
   A run takes twenty minutes to over an hour, and the person comes back to it.
   The page has to answer three questions the moment it opens: where is it, what does it need from me, and what did it do.
2. The way people actually talk to a task is answering its questions and asking for quick changes afterwards.
   The live composer, the intervention path, the spec updates, the folding, the discussion agent and the version history have not been used once outside their tests.
   They work, but they are the wrong shape: a person has to know the mechanism before they can say anything.
3. Almost every decision Friday asks for is a one-click yes.
   Fifty-seven of fifty-nine plans were approved as written and every failure was retried.
   Those clicks should be one click, on the card that asks, and visible from the board and the dashboard.

### What stays

- The server: the runner, questions and answers, run messages, interventions, follow-ups, updates, evidence sets, spec versions and the discussion agent all keep working and keep their endpoints.
  This is a web redesign with one thin routing service on top.
- Components that already do one thing well and are reused as-is: `Transcript`, `DiffView`, `LiveFrame`, `Storyboard`, `EvidencePanel`, `AttachmentStrip`, `PlanQuestionsCard`, `PlanOverviewCard`, `SpecHistoryModal`, `FoldUpdatesDialog`, `PromptBox` (attachments and `@doc` mentions), and the receipts and menu of `LiveComposer`.
- `?task=` deep links, the assistant's `open_task`, the `a` / `r` review shortcuts, push notification URLs, and one run strip per repository on the board.
- The Radix dialog shell: focus trap, scroll lock, Escape, and the full-screen layout under `lg`.

## The design

### One principle

A task is a conversation between a person and Friday.
Everything that happened is a message in one thread, in order.
Everything a person can say goes in one box at the bottom.
The technical record is one click away, under the message it belongs to, never a tab.

### The page

From top to bottom: header, progress strip, the thread, the box.
A Details sheet slides in from the right for the fields nobody needs to drive the task.

**Header.**
The task id and an editable title, one status line in plain words, one primary action for the state the task is in, and an overflow menu.

| State | Status line | Primary action | In the menu |
|---|---|---|---|
| Not started | "Not started yet" | Start working | Details, Export, Delete |
| Working | "Friday is working · Implement, step 2 of 6 · 12 min" | Stop | Details, Export |
| Needs you | "Friday needs your go-ahead on the plan" for a plan gate; "Friday needs you · the <step> step failed" for a failure; "Friday needs you · the check on <step> did not pass" for a check; "Friday needs you · [first line of the question]" otherwise | Review the plan, or Answer (both scroll to the card) | Stop, Details, Export |
| Stopped on a failure | "Stopped: the Test step failed" | Try again | Stop here, Details, Export |
| In review | "Ready for your review · PR #123" | Approve | Ask for changes, Send back, Details, Export |
| Done | "Done · merged 2 days ago" | none | Run again, Details, Export |

Stop keeps its confirm and its promise that the branch survives.
Approve keeps the `a` shortcut and Send back keeps `r`.

**Progress strip.**
One dot per stage of the run, with the stage's title, the current one pulsing.
Clicking a dot scrolls the thread to that stage's card.
A task running on two repositories shows one row per repository, named.

**The thread.**
Cards in the order things happened.
Every card has a plain sentence on its face and a Details disclosure for the rest.

| Card | On its face | Under Details |
|---|---|---|
| The ask | The person's first message: the spec rendered as Markdown, attachments as thumbnails, Edit in place. Once the task has started, a long spec collapses to about fourteen lines with Show the whole ask. Later additions to the task sit under it as small addenda | Version history and restore, when there is more than one version |
| Run line | A grey line: "Run 2 · Feature · started by Jwal". Only drawn when a task has more than one run | Branch, cost, context size |
| Stage | Title and state. Working: the agent's latest sentence, an activity line ("Editing Header.tsx", "Running tests"), and the live frame when it is driving the product. Done: the stage summary and the evidence it attached, inline. Failed: the error in plain words and the choice buttons | The full monospace transcript, model, attempts, check rounds with their findings, and Rerun from here on a finished run |
| Question | Friday's question and its options as buttons. Answered, it collapses to one line: "You: Approve and continue" | The whole account, when the server kept one |
| Plan | The Plan stage's overview (headline, goal, what changes, decisions, risks, checks), its open questions as chips with the recommended pick preselected, and two buttons: "Looks good, go ahead" and "Change something". "Change something" focuses the box | The full plan, Edit, and earlier versions |
| Person message and reply | A message sent while Friday works, with its receipt (sent, delivered, or expired), and the agent's next words after delivery as Friday's reply | |
| Quick change | The instruction as the person's message; Friday's state (queued, applying, applied, failed) and what it did as the reply; re-recorded flows under it | The revise session's transcript |
| Review | "Ready for your review": what changed (the stage summaries), what proves it (evidence, storyboards, Compare and baseline), the PR link, Approve and Ask for changes | See the code (the diff) |
| System line | Approved, reopened, PR merged, canceled, stopped: small grey lines | |
| Team note | A comment, rendered as the person's message with a "note to the team" label | |

The 205 run-log comments Friday writes today render as system lines where the run card does not already say the same thing.

Subtasks and ticket order move to the Details sheet as lists.
Nothing about them changes on the server.

**The box.**
One text box, always at the bottom, pinned.
Attachments paste and drop into it and `@` mentions a project document, exactly as `PromptBox` does today.
The box never asks a person to pick a mechanism.
Instead, one line under it says what Send will do, and the Send button is labelled with it.

| The task is | Typing and pressing Send | Button says | Server path |
|---|---|---|---|
| Waiting on a question | Answers it in the person's own words (the options are buttons on the card) | Answer | `POST /questions/:id/answer` |
| Working, agent reachable | Reaches the agent within seconds, without rerunning anything | Send | `POST /runs/:id/messages` mode `now` |
| Working, agent not reachable (between steps, or after a restart) | Becomes part of the task; the next step reads it | Add to the task | `POST /tasks/:id/interventions` mode `append` |
| In review, or done | A quick change on the same branch and PR; the flows are re-recorded when the task has recorded ones | Ask for the change | `POST /tasks/:id/followup` |
| Not started | Added to the task, for when it starts | Add to the task | `POST /tasks/:id/updates` |

Friday acknowledges every message in the thread with a line of its own: "Got it, passing this on to the agent", "Added to the task", "On it: a quick change is starting".

The box's menu holds the rare choices, each named for what it does:

- Ask a question instead: the read-only discussion agent answers in the thread, nothing changes.
  Available in every state.
- Note to the team: a comment, not an instruction.
- Stop what it is doing and redirect: the interrupt, with its confirm, only while the agent is reachable.
- Rewrite the plan with this: the replan intervention, only when the plan step has passed and the agent is not reachable.
  The plain Send appends; the plan-or-append question is never asked up front.

**Details sheet.**
Priority, assignee, due date, labels, workflow, repositories, subtasks, ticket order, branch, PR, cost, context size, Export, the full activity log, and Delete.
Opens from the header.
Nothing here is needed to drive a task, which is why it is not on the page.

### Plain words

The page speaks product, not runner.

| Today | On the page |
|---|---|
| run, running | "Friday is working"; the word run appears only on the run line of a task with several |
| stage | step |
| worktree, branch | Details only |
| gate | "Friday needs your go-ahead" |
| intervention, follow-up | "added to the task", "quick change" |
| judge, check round | "a second agent checked the work" on the card; rounds under Details |
| PR | "the change, ready to merge", with the link |

Stage titles come from the workflow and show as they are (Plan, Implement, Test, Verify in browser, Self-review, Sync with main).
Renaming the seeds is a workflow change and is out of scope here.

### Deep links and entry points

`?task=` stays.
`?tab=` and `?focus=` become `?at=`: `at=plan` scrolls to the plan card, `at=review` to the review card, `at=composer` focuses the box.
The old values keep working for one release through a map (`tab=plans` to `at=plan`, `tab=technical&focus=composer` to `at=composer`, anything else to the top).
The board strip's View plan and live line, the dashboard's Needs-you rows and the push notification URLs point at the same task and land where they always did.

### Live behaviour

The thread is built once per render from `TaskDetail` plus the active run's event stream, by a pure function with fixtures for every state.
A `state` event refetches the task and the thread re-sorts; a `run_event` appends to the working card's transcript and refreshes its face line, the way the board's live line works today.
The thread opens at its tail and follows it the way `Transcript` does: only the reader's own scrolling stops it, and scrolling back to the bottom resumes it.
A deep link to a card wins over the tail on open.
Acting on a card (answering, approving the plan, Approve or Send back) and sending from the box pull the thread back to its tail.
A reader who has scrolled up is never yanked: new cards raise a small Jump to the latest pill instead.

### Small screens

The dialog is already full screen under `lg`.
The box pins to the bottom above the safe area, the progress strip collapses to "Step 2 of 6 · Implement", and Details is a bottom sheet.

## The steps

Each step is one pull request, stacked on one branch, `friday/task-page`.
Steps 1 and 2 touch disjoint files and can be built in parallel; 3 follows both; 4 follows 3; 5 follows 4.

### Step 1: server foundation

- `StageState` gains `started_at` and `finished_at` (`packages/shared/src/api.ts`); `runner/stage.ts` writes them where it sets a stage running, done or failed.
  Stages are JSON on the run row, so there is no migration.
- `services/taskChat.ts`: `composerState(taskId)` returns what Send would do right now (`action`, the label, the helper line, and the question or run id it targets, plus `can_interrupt` and `can_replan`), and `say(taskId, userId, text, { mode? })` performs it by calling the existing services, in the order of the table above.
  It is the one place the routing lives; the web never decides.
- Types `ComposerState`, `SayRequest` and `SayResult` in `packages/shared/src/api.ts`.
- Routes `GET /tasks/:id/composer` and `POST /tasks/:id/say` in `routes/tasks.ts`, validated through `validate.ts`.
  The existing endpoints stay; the board strip and the assistant use them.
- `TaskDetail` gains `messages` (every run message on the task, with its run id), so the thread does not fetch per run.
- Tests: `composerState` and `say` for each state including the boundaries (a question open while a message is live, a task with a branch but no worktree), the two routes, and the stage timestamps.

Model for the executing agent: sonnet.

### Step 2: the thread model

- `pages/task/thread/buildThread.ts`: a pure function from `TaskDetail` and the live events to an ordered `ThreadItem[]` (a discriminated union, one member per card in the table).
  Questions, messages, interventions, follow-ups and evidence attach to the run and stage they carry; comments and updates fall in by time against run boundaries.
- Fixtures for every state: not started, working with a reachable agent, waiting on a plan gate, waiting on a failure, waiting on a free question, in review, done, several runs, two repositories, a quick change queued and applied.
- No components in this step.

Model: sonnet.

### Step 3: the page

- `pages/task/TaskModal.tsx` becomes header, progress strip, thread, box and Details sheet.
  The tabs and the rail go.
- `pages/task/Header.tsx` grows the status line and the per-state primary action; `pages/task/ProgressStrip.tsx` is new.
- `pages/task/thread/`: one file per card, reusing the components listed under What stays.
- `pages/task/DetailsSheet.tsx`: the rail's fields, subtasks and ticket order, the activity log.
- `pages/board/Board.tsx`: `openTask` takes `at` and maps the old `tab` and `focus` values.
- For this step only, the box is the existing `TaskComposer` from `composers.tsx`, mounted pinned at the bottom, so the PR ships whole without the composer work.
- Tests: the modal through `userEvent` in every fixture state, the header actions, the strip's scroll, the deep links.
  `TaskModal.test.tsx`, `OverviewTab.test.tsx`, `PlansTab.test.tsx`, `EvidenceTab.test.tsx` and `Transcript.test.tsx` are rewritten as thread tests; `BoardMultiRepo.test.tsx` only changes its imports.

Model: opus for the cards and the header, since the wording and the hierarchy are the product; sonnet for the Details sheet and the deep-link map.

### Step 4: the box

- `pages/task/composer/TaskComposer.tsx` over `GET /composer` and `POST /say`: the state line, the labelled Send, `PromptBox` for the text, the menu with its four items, receipts for undelivered messages, and Friday's acknowledgement line in the thread.
- `composers.tsx`, `ActiveRunComposer.tsx` and `QuickChange.tsx` are deleted with their mode pickers and the replan-or-append prompt; `FixConflictsButton` moves onto the review card next to the PR.
- Tests: the box in every state through `userEvent`; `AddToRunningTask.test.tsx` and `Composer.test.tsx` are rewritten against it.

Model: opus.

### Step 5: cleanup and docs

- Delete `OverviewTab.tsx`, `EvidenceTab.tsx`, `DiscussionTab.tsx`, `PlansTab.tsx`, `TechnicalTab.tsx`, `ActivityTab.tsx`, `PropertiesRail.tsx`, `UpdatesSection.tsx` and their tests; `pages/TaskModal.tsx` re-exports only what still exists.
- `docs/architecture.md` section 4 describes `pages/task/thread/` and `pages/task/composer/` instead of the tabs.
- Leave the server as it is: `services/discussion.ts` feeds the discussion agent the task's last 20 comments as its only context, so the run summary comment ("Run #n complete", "canceled by the human") is what lets it answer "what did the run do" - stopping Friday from writing these would blind that agent.
  The thread hides the redundant lines instead, in `buildThread.ts`'s system-line filter (`systemLine.ts`).

Model: haiku for the deletions and the barrel, sonnet for the docs.

### Later, in their own plans

- A triage agent for the idle case, so "Can you make it blue?" and "Why is it blue?" both just work without the Ask item in the menu.
- Retrying a timed-out step once by itself before asking, since every one of the 24 failure questions was answered Retry.
- Approving a plan from the dashboard's Needs-you row.
- A full-page route for a task, for sharing outside the board.

## Verification

Every step: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, all green.

The whole program, once, by hand: a sandbox copy of the live database on a second port (`VACUUM INTO`, every running or waiting run canceled in the copy, `auto_run = 0`, `verification = NULL`, no pending follow-ups), driven with Playwright through the real dialog with the agent mocked by `FRIDAY_FAKE_CLAUDE`, and each state screenshotted at 100 percent DPI at desktop and phone widths.

After the merge, on the live instance: open a task that is working, send one message from the box, and watch the reply land.
That is the first real use of the message path, and it is the moment this plan is for.

## Out of scope

- Removing comments, updates, folding or spec versions from the server.
  They keep their data and their endpoints; only their place on the page changes.
- Renaming the seeded stage titles.
- The whiteboard and its breakdown review.
- Product tasks and cross-repository scoping (`docs/product-tasks-plan.md`).
  The thread already draws one run per repository, which is the shape that plan needs.

## Decisions for Jwal

1. Team notes: keep "Note to the team" in the box's menu (recommended, six comments exist), or drop comments from the page altogether.
2. Plan gate: keep the human gate but make it one click (recommended), or default new projects to Auto Approve Plans since 57 of 59 were approved unchanged.
3. Asking versus telling when nothing is running: the explicit "Ask a question instead" menu item now (recommended, deterministic and cheap), with the triage agent as a later step.
