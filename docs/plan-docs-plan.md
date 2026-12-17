# Plan documents: a plan you already have, broken down into tasks from the Docs tab

An ordered plan, agreed with Jwal on 2026-09-07, for turning a plan that already exists as a file into tasks without a whiteboard conversation first.
It was written against `main` at 0aa4b65, after the workflow speed program (PRs #151 to #153) merged.

## The problem

The whiteboard is the place to think an idea through with Friday and then break the result into tickets.
That is the right tool when the plan does not exist yet.
It is a detour when the plan already exists as a Markdown or PDF file: the person has to open a session, attach the file, send a message that says "this is final, do not re-plan", wait for a reply, and only then press "Break down into tasks".
The reply exists only because `services/planMode.ts` `breakdown()` refuses a session with no `claude_session_id`; nothing about the breakdown itself needs the conversation.

Once the tickets exist, nothing connects them back to the file.
The Docs tab shows the plan as one more reference document, with no sign that it has been turned into tasks, no link to the umbrella, and no way to tell whether the plan changed after the breakdown.

## Decisions

Jwal decided these on 2026-09-07.

1. The Docs tab gets a Plans section beside the existing documents.
   A plan is an ordinary document with a kind, uploaded or written the same way, and every existing document is a reference document.
2. A plan has one primary action, "Break down into tasks", and it goes straight to the review dialog the whiteboard already uses.
   No chat turn stands in front of it.
3. A converted plan shows its state on the row: not broken down, breaking down, converted with a link to the umbrella, and the umbrella's progress after that.
   The state is derived from the link between the document and the umbrella, never a flag a person could leave stale.
4. The plan document is pinned to the umbrella and staged into every child run, so tickets can stay short and the agent still reads the whole plan.
   This is Phase 1 of [`autopilot-plan.md`](./autopilot-plan.md) built early, with the Docs tab as its front door, and the autopilot program continues from it rather than building the pin again.
5. A plan longer than one breakdown, or a plan edited after its breakdown, is handled by one action, "Break down more", which proposes only tickets the umbrella does not have yet.

## Where the code stands

- `docs` rows (`db/rows.ts` `DocRow`) carry a slug, a title, a description, and one attachment holding the current file.
  Markdown, text, CSV, JSON, images and PDFs are accepted (`services/docs.ts` `create`), and text-typed documents are editable in place.
- `services/docs.ts` `stage()` copies documents into `.friday/docs/` under a working directory and `promptSection()` names them in the prompt.
  The whiteboard stages the documents a message mentions with `@doc:` (`planMode.ts` `runTurn`), and a run stages the documents its task mentions.
- `planMode.ts` `breakdown()` resumes the session and sends `breakdownPrompt()`, which lists the project's repositories and workflows, caps the proposal at `MAX_PROPOSED_TASKS` (six), and parses a JSON marker line into `ProposedTask[]` with `depends_on` edges plus derived `overlap` edges.
- `POST /projects/:id/tasks/batch` (`routes/tasks.ts`) creates the umbrella and its children in one transaction, records `task_deps`, and sets `tasks.plan_session_id` on every child.
- `pages/PlanMode.tsx` `BreakdownModal` is the review dialog: an umbrella title, one editable row per ticket with a keep toggle, and Create.
  The file is 1,104 lines, past the 400-line rule.
- `services/scheduler.ts` starts `ready` tasks when `projects.auto_run` is on, honours `task_deps`, and skips umbrellas.
  No project on the live instance has ever had auto-run on, per [`task-creation-plan.md`](./task-creation-plan.md).
- `pages/Docs.tsx` is one list with search, upload, drag and drop, a note editor, and a pane for the open document.
  It is 683 lines, also past the rule.
- Migrations ran to `0045-tasks-workflow-null-means-dynamic`.
  The autopilot plan reserved `0046-tasks-feature-doc` for the umbrella pin; this plan takes that id and the same shape, so the autopilot program finds it done.

## The design

### The Plans section

The Docs tab becomes two sections, Plans first and Reference below, each with its own count.
Upload and the note editor gain a kind choice, Plan or Reference, defaulting to Reference.
A document's kind can be changed from the pane by an editor, so a plan uploaded as a reference document is one click from being one.
Search spans both sections.

A plan row shows the title, the file kind, and a state badge:

| State | Badge | Action |
|---|---|---|
| No umbrella points at the document | "Not broken down" | Break down into tasks |
| A plan session is running for it | "Breaking down", with the live step from the plan events | Cancel |
| An umbrella points at it | "N tasks, M done", or "Done" when the umbrella is done, linking to the umbrella | Break down more |
| An umbrella points at it and `docs.updated_at` is later than the umbrella's `created_at` | "Changed since breakdown", same link | Break down more |

The pane for an open plan shows the same badge and actions above the content.

### Break down into tasks

The action calls `POST /docs/:id/breakdown`.
The server creates a plan session named after the document, links it to the document, stages the document under the session's files directory the way `runTurn` stages `@doc` mentions, and runs one turn.
That turn is the whiteboard's first-turn framing (`buildFirstPrompt`: the project, its repositories, the working directory) followed by `breakdownPrompt()`, with one paragraph in front: the plan is the staged document, it is already decided, and the tickets must cover it and nothing else.
The turn is not steerable, exactly like the existing breakdown turn.
The response is the same `BreakdownResult`, and the session keeps its `claude_session_id`, so the person can open it on the Whiteboard afterwards and argue with the result.

The web opens `BreakdownModal` with the result and the document's title as the default umbrella title.
The batch request carries `plan_session_id` as today plus `feature_doc_id`, the document's id.
The batch route writes it on the umbrella.

### Create and run

`BreakdownModal` gets a second button, "Create and run", beside Create.
It creates the batch with the children in `ready` instead of `backlog`, and if the project's auto-run is off it turns it on.
A line under the buttons says which of those will happen, so nobody is surprised by a project setting changing.
The scheduler then starts the tickets in dependency order, as it does today for any ready task with edges.
The whiteboard's own breakdown gets the same button for free.

### Pinned to the umbrella and staged into every child

Migration `0046-tasks-feature-doc` adds `feature_doc_id INTEGER NULL REFERENCES docs(id) ON DELETE SET NULL` to `tasks`, as the autopilot plan specifies.
`services/docs.ts` `stage()` learns about the parent: a run on a task with a `parent_id` also receives its umbrella's plan document as `.friday/docs/plan.<ext>`, and `runner/prompts.ts` adds one sentence saying what it is and that the ticket is one slice of it.
A whiteboard breakdown with no document behind it writes its `plan_files` into one new plan document, slug `plan-<umbrella number>`, and pins that, so both paths end in the same shape and the autopilot program's handoff sections have a document to append to.

### Break down more

`POST /docs/:id/breakdown` with an umbrella already pinned resumes the plan session and sends `breakdownPrompt()` with one added section listing the umbrella's existing children by title, status and touched files.
The rules gain two lines: propose only work the plan calls for that no existing ticket covers, and name an existing ticket in `depends_on` by its id where a new one must wait for it.
The parser accepts task ids alongside sibling indices in `depends_on`, and the batch route accepts an `umbrella_id` and appends to that umbrella instead of creating one.
An empty proposal is a valid answer; the dialog says the plan is fully covered.

This one action serves both a plan too long for six tickets, where the person presses it again once the first wave is done, and a plan edited after its breakdown.
Waves stay small enough to review, and the umbrella's cap of twenty children from the autopilot plan applies.

### Portability

`services/portability/projectExport.ts` carries a document's kind, and `taskExport.ts` carries the umbrella's pinned document by slug; the imports restore both.

## Contract

Declared once in `packages/shared/src/api.ts`:

- `Doc` gains `kind: 'reference' | 'plan'` and `breakdown: { umbrella_id: number; umbrella_status: string; children: number; done: number; changed_since: boolean } | null`.
- `Task` gains `feature_doc_id: number | null`.
- `TaskBatchBody` gains `feature_doc_id?: number`, `umbrella_id?: number`, and `start?: boolean`.
- `BreakdownResult` is unchanged; `ProposedTask.depends_on` entries may also be `{ task_id: number }` for an existing sibling.
- `POST /docs/:id/breakdown` returns `BreakdownResult`; `POST /docs/:id/breakdown/cancel` cancels the running turn.
- `PlanSession` gains `doc_id: number | null`.

Migrations, in order, none reusing a shipped id:

| Id | Change |
|---|---|
| `0046-tasks-feature-doc` | `tasks.feature_doc_id` |
| `0047-docs-kind` | `docs.kind TEXT NOT NULL DEFAULT 'reference'` |
| `0048-plan-sessions-doc` | `plan_sessions.doc_id INTEGER NULL REFERENCES docs(id) ON DELETE SET NULL` |

`db/rows.ts`, `test/fixtures.ts` and the drift test follow each one.

## The steps

All on one branch, `friday/plan-docs`, in the worktree `C:\Users\Jwal\Desktop\Friday-plan-docs`, off `main` at 0aa4b65, with `npm ci` run there.
The main checkout serves the live instance on port 4520 and is never edited by this program.
Steps 1 to 3 share the schema and go first, one after the other.
Steps 4 to 7 touch disjoint files and run at the same time.
Step 8 integrates them, step 9 verifies in a sandbox, step 10 writes the docs.

| Step | What | Files | Model |
|---|---|---|---|
| 0 | This document, the worktree, the three migrations, `rows.ts`, `fixtures.ts`, the shared types with stub values so the tree compiles | `docs/`, `db/`, `shared/src/api.ts`, `test/fixtures.ts` | the session |
| 1 | `docs.kind` through the service and routes: create, upload, update, list with the `breakdown` summary derived from the pinned umbrella; route tests | `services/docs.ts`, `routes/docs.ts`, `routes/docs.test.ts` | sonnet |
| 2 | Breakdown from a document: `planMode.ts` `breakdownFromDoc()`, the session named and linked, the staged document, the prefixed prompt; the "more" variant with existing children and id-based edges; `mockClaude` tests for both, including the empty proposal | `services/planMode.ts` (split `breakdown/` out of it first, it is 1,088 lines), `routes/planMode.ts`, tests | opus |
| 3 | Batch route: `feature_doc_id`, `umbrella_id` append, `start` creating children ready and switching auto-run on; the whiteboard path writing `plan_files` into a plan document; tests | `routes/tasks.ts`, `services/feature.ts`, `routes/tasks.test.ts` | sonnet |
| 4 | Staging into children: `docs.stage()` reads the parent's pin, `runner/prompts.ts` names it; staging test for a child and a plain task | `services/docs.ts`, `services/runner/prompts.ts`, tests | sonnet |
| 5 | Docs tab split into `pages/docs/`: `PlansSection.tsx`, `ReferenceSection.tsx`, `PlanBadge.tsx`, the kind choice on upload and in the pane, the breakdown and cancel calls, live "Breaking down" from plan events; `Docs.tsx` becomes the barrel; web tests through `userEvent` | `pages/docs/`, `pages/Docs.tsx`, `pages/Docs.test.tsx` | opus |
| 6 | `BreakdownModal` moved to `pages/plan/BreakdownModal.tsx` with the default title, the append mode, and "Create and run" with its explanatory line; `PlanMode.tsx` imports it; tests | `pages/plan/`, `pages/PlanMode.tsx`, tests | sonnet |
| 7 | Portability: kind on documents, the pin on umbrellas, round-trip tests | `services/portability/`, tests | haiku |
| 8 | Integration: the four gates, fixes, one commit per step | everything | the session |
| 9 | Sandbox pass on a copy of the live database on port 4623: upload `docs/task-tabs-plan.md` as a plan, break it down, Create and run with the fake agent, watch the badge count up, edit the plan, Break down more; screenshots at desktop and phone widths | scratchpad | sonnet |
| 10 | `docs/architecture.md`: the Docs section and the whiteboard section | `docs/` | haiku |

**Status:** planned 2026-09-07, nothing built.

Agents never commit, and never run `git stash`, `checkout`, `reset`, or `clean`.
The session runs the four checks and commits one step at a time.
Nothing is pushed and no PR is opened until asked.

## Verification

Every step: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, all green.

The whole program, once, in the sandbox of step 9: a sandbox copy of the live database (`VACUUM INTO`, every running or waiting run staged as `waiting`, `auto_run = 0`, `verification = NULL`, no pending follow-ups) on port 4623, driven with Playwright.
The pass covers a Markdown plan and a PDF plan, a plan that produces the empty "fully covered" answer on Break down more, and a child run whose prompt names `.friday/docs/plan.md`.

After the merge, on the live instance: upload one of the plans in `docs/` as a plan, break it down, and confirm the badge links to the umbrella and the umbrella's Spec tab shows the pinned document.

## Out of scope

- Autopilot itself: agent gates, the counter agent, proposals from stages, and the handoff sections.
  This plan lands the pin and the staging those build on; the autopilot plan's Phase 1c onward continues from here.
- A heading-based splitter that maps plan sections to tickets without the agent.
  The breakdown already decides repository, workflow, touched files and order, and a mechanical split would lose all of that.
- Raising `MAX_PROPOSED_TASKS`; waves through Break down more keep each review small.
- Versioned plan documents with diffs; "Changed since breakdown" compares timestamps only.
- Turning the New task dialog's single ticket into an umbrella; that stays the autopilot plan's "Develop as a feature".
