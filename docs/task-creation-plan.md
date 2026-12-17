# Friday task creation plan

An assessment of how a task gets created and started in Friday as of 2026-09-05, and an ordered plan to make that flow simple enough for a non-technical person.
The plan is written so each step is one pull request that lands green on its own, stacked in order on one branch.

## Where the flow stands

A person goes through four screens to get an agent working on something.

1. Tasks tab, New task: a dialog opens on an Auto / Manual tab choice before anything is typed.
2. Generate with AI: the dialog closes, a toast says the ticket "lands in Plan", and a Drafting row appears at the foot of the Plan column under a dashed line, with a badge in the toolbar.
3. Review: clicking the draft reopens the same dialog as the engineer's form: title, a raw Markdown editor in monospace with Raw as the default view, priority, assignee, workflow, repository chips, labels. Then Create.
4. Start: the task lands in Backlog and nothing runs. The person opens it and presses Start run, or finds the hover-only play button on the row.

### What the live instance says

The numbers come from the live database on 2026-09-05 (90 tasks across 5 projects, nearly all in the Friday AI project, so this is mostly one experienced user).

| Signal | Value |
|---|---|
| Tasks started within 5 minutes of creation | 66 of 90 |
| Projects with Auto-run on | 0 of 5 |
| Tasks with labels, due dates, or subtasks | 0 |
| Tasks with an assignee | 10 of 90 |
| Tasks left on the default P2 priority | 69 of 90 |
| Spec v1 written by the AI draft vs typed by hand (since versioning shipped) | 12 vs 3 |
| Tasks created by the voice assistant | 8 |
| Whiteboard sessions that produced tasks | 0 of 2 |
| Tasks with no workflow at all | 15 |

The real flow is "describe it, let Friday write it, start it now".
Four of the seven review fields are never used.
The Backlog versus Up-next queue only means something when Auto-run is on, and it never is.

### One real bug

There is no project default workflow.
The new-task form preselects the first workflow alphabetically, which is Bugfix, and `POST /tasks/:id/start` and the assistant's `start_task` fall back to the same alphabetical pick for a task with no workflow.
Feature's own description calls itself the default for new functionality.
A person who never touches the Workflow dropdown gets Bugfix for a feature.

### What stays

- The background drafting service (`services/improve.ts`, the `task_drafts` table, `draft_event` on the bus) is the right architecture: it survives reloads, the voice assistant depends on it, and it works. Only where it is shown changes.
- Markdown as the spec format. Agents read it. It is hidden by default, not removed.
- The whiteboard for multi-task planning.
- The assistant's `create_task`, `open_draft`, `confirm_draft` and `discard_draft` actions and the `draftDialog` registration the open dialog makes.

## The design

One principle: one box, one path, working within a minute.

### The dialog has three states, not two modes

**Ask.** One text box, "What do you want done?", with the paste-and-drop attachments and `@doc` mentions the box already has.
One primary button, Generate with AI.
A quiet "Write it myself" link for people who want the form.
No tabs.

**Drafting.** The dialog stays open and narrates the agent's live steps ("Reading the project", "Writing the ticket") from the same `draft_event` stream the board's Drafting row reads today.
Two ways out: Stop (discards the draft, keeps the words) and Close (the draft keeps running in the background exactly as now, and the board's Drafting row is where to find it).
When the draft is ready, the dialog moves to Review by itself.
When it fails, the dialog shows the error in place with Try again and Write it myself; the words and the attachments are kept.

**Review.** A document, not a form.
The title as one plain input.
The description rendered as Markdown by default, with an Edit pencil that swaps in the raw editor and a Done that swaps it back.
One compact row of what Friday chose: Workflow, Repository, Priority, each a small labelled select.
Everything else (assignee, labels, multiple repositories) sits under a "More options" disclosure, collapsed.
They stay editable afterwards in the ticket's properties rail.
"Improve with AI" stays in the banner for a rewrite.

The manual path is the Review state with empty fields and the raw editor open, since there is nothing to render yet.

### The primary action starts the work

The review's primary button is **Start working**: it creates the task and starts it in one press, then opens the ticket, whose Overview shows the live session.
**Save for later** is the secondary: the task lands in Backlog and the dialog closes with a toast.
The multi-repository confirmation and the blocked-by warning stay exactly as they are on the board's play button.

### A project has a default workflow

A `default_workflow_id` column on `projects`, seeded to the project's Feature workflow, a picker in Project settings, and one server-side resolver used by the form default, the start fallback, the assistant's start fallback, and the drafting prompt ("the project default is Feature; keep it unless the ticket clearly points elsewhere").

### The board reflects how people actually work

When Auto-run is off, Plan is one list.
The Up next / ready line / Backlog split appears only when Auto-run is on, because that is the only time the split does anything.
The three draft badges in the toolbar collapse into one.
Ready and failed drafts join the dashboard's Waiting-on-you strip, which does not show them today.

## The steps

Each step is one pull request.
Steps 1 and 2 touch disjoint files and can be built in parallel; 3 follows 2, and 4 follows 3.

### Step 1: project default workflow

Server:

- Migration `0035-projects-default-workflow`: add `projects.default_workflow_id INTEGER`, then backfill every project whose value is null to its workflow named Feature, if it has one.
- `db/rows.ts`: `default_workflow_id: number | null` on `ProjectRow` and in `TABLES.projects`.
- `services/tasks.ts`: `defaultWorkflowId(projectId)` returns the project's default if it still exists in the project, else the workflow named Feature, else the first by name, else null.
- `routes/tasks.ts` `POST /tasks/:id/start` and `services/assistant.ts` `start_task` use it instead of `ORDER BY name LIMIT 1`.
- `routes/projects.ts`: the detail payload carries `default_workflow_id`; `PATCH` accepts it (`optionalId`, must belong to the project, null clears); `POST /projects` sets it to the seeded Feature workflow.
- `services/improve.ts`: the prompt marks the default in the workflow list and tells the agent to use it when nothing clearly fits.
- `packages/shared/src/api.ts`: `default_workflow_id?: number | null` on `ProjectDetail.project` (optional, like `verification`, so older fixtures need not carry it).

Web:

- Project settings, General: a "Default workflow" select next to Auto Approve Plans, admin only.
- The new-task form and the ticket header's Start run fall back to the project default, not `workflows[0]`.

Tests: migration backfill, project detail and patch, the start fallback on the route and in the assistant, the prompt, the settings picker, the form default.

### Step 2: the dialog

Web only.
`pages/board/NewTaskModal.tsx` becomes a thin re-export of `pages/board/newTask/`, following the `pages/task/` pattern, with one file per state and one hook for the form.

- The Board derives the dialog's `source` from live board data by id, so a draft that moves from running to ready updates the open dialog in place, and opening a running draft from the board opens the dialog in its Drafting state.
- The draft-step narration (`draftLine` in `board/rows.tsx`) moves to `board/shared.ts` so the row and the dialog share it.
- Blank drafts keep persisting to localStorage, attachments keep riding the bucket token through every round trip, and the assistant's `registerDraftDialog` keeps working.
- `NewTaskModal.test.tsx` is rewritten to the three states; `BoardDrafts.test.tsx` is updated where it names the old tabs.

### Step 3: start working

Server:

- The start precedence (explicit request, the task's repos, the project's first repo; the task's workflow, the project default) moves out of the route into `services/startTask.ts`, and both `POST /tasks/:id/start` and the new `start: true` flag on `POST /projects/:id/tasks` call it.
- With `start: true`, the create route creates the task and starts it, and answers with the task plus `run_ids`.

Web:

- Review's buttons become Cancel, Save for later, Start working.
- Start working is disabled, with the reason in its tooltip, when the project has no repository.

Tests: the route with and without `start`, the service precedence, and the two buttons.

### Step 4: board and dashboard

- Plan renders one list when `auto_run` is off, ordered by position alone (a task keeps its status when dragged, so the list only ever reorders), and the current two-list layout when it is on.
- The toolbar shows one draft badge: a failed draft wins, then ready, then drafting.
- `GET /dashboard` gains `drafts`: ready or failed drafts across the person's projects, with the project name and a title; the dashboard's Waiting-on-you strip lists them and links to `/projects/:id/board?draft=:id`, which already opens the dialog.
- A failed draft's board row says to open it to retry.

Tests: the single-list board, the badge, the dashboard payload and strip.

## Verification

Every step: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, all green.

The whole program, once, by hand: a sandbox copy of the live database on a second port (snapshot with `VACUUM INTO`, cancel every running or waiting run, `auto_run = 0`, `verification = NULL`, no pending followups), driven with Playwright through the real dialog with the drafting agent mocked, and each state screenshotted at 100 percent DPI inside the renderer.

## Out of scope

- Approving the Feature plan gate from the run strip on the board rather than inside the ticket. It is the next thing a non-technical person hits and it deserves its own plan.
- The whiteboard's breakdown review.
- Removing Backlog and Ready as statuses. The single list is a rendering choice; the statuses stay for Auto-run.
