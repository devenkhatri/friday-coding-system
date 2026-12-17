<!-- friday-map covers=packages/web/src/pages/board/,packages/web/src/pages/Board.tsx,packages/web/src/pages/BoardPlanDrag.test.tsx,packages/web/src/pages/BoardDraftDrag.test.tsx,packages/web/src/pages/Dashboard.tsx,packages/web/src/pages/Chat.tsx,packages/web/src/pages/Memory.tsx,packages/web/src/pages/MemoryCompose.tsx,packages/web/src/pages/Lessons.tsx,packages/web/src/pages/lessons/,packages/web/src/pages/dashboard/ synced=2c211571088d16c1ce05eaf57ab1966a61194ac9 -->
# Web: board and project pages

The kanban board a project opens into, the cross-project Dashboard, and the pages for a project's memory, lessons and free-form chat. Lifecycle: the board is the always-open view of a project's tasks across backlog/plan/console(running)/review/done zones; Dashboard, Memory, Lessons and Chat are each a standalone page reached from the sidebar.

## Files

- `Board.tsx` (barrel at `pages/Board.tsx`, real implementation at `pages/board/Board.tsx`) - the kanban board; re-exports `FixConflictsButton`, `NewTaskModal`, `RunStrip` for existing imports/tests.
- `board/DoneDialog.tsx` - the done-column dialog; `DoneRow` (plain rows) and an umbrella's simpler done row.
- `board/RunStrip.tsx` - one strip per active run on a card; reads a run's `scope` to show "project"/"Whole project" for a lead run instead of one strip per repository.
- `board/LeadCard.tsx` - a project-scope lead run's own card face.
- `board/UmbrellaCard.tsx` - a task-with-subtasks' face wherever the board would otherwise show a plain row: a progress bar in Plan, "which subtasks are running/waiting" in the console zone, a Mark-done offer in Review once every child is review or done.
- `board/MergeAllPanel.tsx` - Merge All; shows "Merge order: ..." per queued task from `orderedRepoNames()`.
- `board/FixConflictsButton.tsx` - revives a task's worktree to resolve a merge conflict by hand.
- `board/GateAnswers.tsx` / `board/QuestionBadge.tsx` - answering a paused gate/question from the board, and the "needs an answer" badge (suppressed while the counter agent is deciding).
- `board/PlanColumn.tsx` - the Plan-zone column, including umbrella expansion; the "ready line" between Up next and Backlog is its own drop band around the hairline rather than the hairline itself, so a drag aimed at the boundary actually lands (task #127, regression-tested by `BoardPlanDrag.test.tsx`).
- `board/consoleItems.ts` - the console (running) zone's item list, including lead/child grouping.
- `board/rows.tsx` / `board/shared.ts` - shared row rendering and small cross-file helpers.
- `board/newTask/` - the New Task dialog: `NewTaskModal.tsx` (takes an optional `seed: TaskDraft | null`, task #140 - words a caller already has with no draft row behind them, e.g. `web-task-page.md`'s `followUpSeed.ts`; opens straight on the review step with the editor open, the same as writing it yourself), `AskStep.tsx` (the Ask step also carries `AutopilotSwitch`, task #122's off-by-default toggle for whether the counter agent decides every human checkpoint), `DraftingStep.tsx`, `ReviewStep.tsx` (the "Waits for" dependency picker, More-options disclosure), `RepositoriesField.tsx` (starts empty; a hint line explains why), `useNewTaskForm.ts` (also takes `seed`, read once at mount like a draft's `input`/`draft`; holds `autopilot`/`setAutopilot`, drafted with the blank form's own key so it survives the dialog remounting under a draft id, and never seeded from an AI draft or a seed).
- Task #109's "Start another" button (`NewTaskModal.tsx`'s `startAnother`, surfaced on `DraftingStep.tsx` and `ReviewStep.tsx`, omitted from `AskStep.tsx` since a blank Ask has nothing to leave behind) opens a second, unrelated ticket without leaving the dialog: a draft behind it (`source`) is only detached via `onDiscardSource`, not deleted, so it keeps writing (or sits finished/failed) wherever the board would otherwise show it; hand-typed words that never became a draft are the only thing actually discarded. Undefined (hidden) for the subtask dialog (`parentId` set).
- `Dashboard.tsx` - health, stats, activity feed, failures, and review items across every project the user is in, from `DashboardPayload`.
- `Chat.tsx` - the project-scoped free-form chat page (`services/chat.ts` on the server).
- `Memory.tsx` / `MemoryCompose.tsx` - browsing a project's memory tiers and composing a new note by category.
- `Lessons.tsx` (barrel) / `lessons/` - `FilterBar.tsx`, `LessonCard.tsx`, `IncidentRow.tsx`, `filters.ts`, `Memories.tsx` (what the assistant remembers, with Forget and Remember), `Goals.tsx` (the person's goals, with inline next action, Pause and Done), `Skills.tsx` (procedures the operator learned: proposals to Accept or Reject, History, Retire, the automatic-accept switch); browsing and filtering the `lessons` table by category and outcome.
- `BoardPlanDrag.test.tsx` / `BoardDraftDrag.test.tsx` (at `pages/`, alongside `Board.tsx`, not inside `board/`) - drag-and-drop regression coverage for the Plan column: every valid drop target around the ready line accepts a card dragged from Backlog into Up next, not only the hairline itself; a finished draft dragged out of Drafting confirms into a task at the spot it was dropped.

## How it fits

`Board.tsx` is reached from `ProjectShell` (`App.tsx`, see `web-shell.md`) and opens `web-task-page.md`'s `TaskModal` on a card click, passing `initialTab`/`initialAt` from the URL.
Reads `['board', projectId]` and related query keys, invalidated by scoped `state` events from `server-tasks-workflows.md` and `server-runner.md`.
`board/newTask/` calls the task-drafter (`server-ai-features.md`'s `improve/`) for "Improve with AI" and creates the task through `routes/tasks.ts`.

## Rules

- A page file that grows past a few hundred lines gets the same treatment `board/` already has: a folder with a thin re-exporting barrel at the old path, so existing imports and tests keep working.
- `RepositoriesField.tsx` seeds `repoIds` only from an AI draft or a restored draft, never from the project - a task must carry no repositories until a scope stage names them or a person attaches one by hand.
- An umbrella task is never given its own run strip, PR link, or diff - `UmbrellaCard.tsx` is what stands in for that everywhere the board would otherwise show a plain task row.
- Click through `userEvent` in this folder's tests, not raw DOM events or direct handler calls.
