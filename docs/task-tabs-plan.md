# Friday task page plan: Chat plus the record

An ordered plan, agreed with Jwal on 2026-09-06, for the second shape of the task dialog.
It follows [`task-page-plan.md`](./task-page-plan.md), which turned the dialog into one thread and one box and removed the six tabs and the properties rail.
That was too far in one direction: the thread is the right way to drive a task, but it is the wrong place to keep the record.
A person opening a task could no longer see at a glance how many runs it had, what evidence it produced, what the plan said, or what the original ask was.

This plan keeps the thread as the way to drive a task and brings the record back as tabs, refined.

## Decisions

Jwal decided these on 2026-09-06.

1. The tabs are Chat, Spec, Plan, Runs, Evidence and Activity, in that order.
   Team notes stay in Chat as labelled notes; there is no Discussion tab.
2. The properties rail comes back on the right of every tab.
   The Details sheet is deleted.
3. Chat opens by default, always.
   A `?tab=` deep link opens a specific tab.
4. The message box lives only on the Chat tab.
   The other tabs are the record; they keep only their own actions (Approve on Plan, Rerun from here and Approve on Runs, Re-verify on Evidence).

## The page

From top to bottom: header, tab bar, then the body, which is the open tab on the left and the rail on the right.

**Header.**
Unchanged from `task-page-plan.md`: id, editable title, the status line in plain words, the one primary action for the state, and the overflow menu.
The Details item leaves the menu; everything it opened is now on the rail or on a tab.

**Tab bar.**
Six tabs with a count or a dot where it helps:

| Tab | Badge |
|---|---|
| Chat | A dot while Friday needs the person (a question or a plan gate is open, or a step failed) |
| Spec | None |
| Plan | A dot while a plan is waiting for approval |
| Runs | The run count, when the task has at least one run |
| Evidence | The number of evidence sets plus loose files, when there are any |
| Activity | None |

The tab is in the URL as `?tab=` so the board strip, the dashboard, push notifications and the assistant can land on it.
Under `lg` the bar scrolls sideways.

**Rail.**
Status with Approve, Send back and Rerun, the PR link, priority, assignee, due date, labels, workflow, repositories, and Delete at the bottom for admins.
Branch, cost and context size move to the Runs tab, where they belong to a run.
Subtasks and ticket order move to the Spec tab, because they describe what the task is.
The rail is the `PropertiesRail` this dialog had before PR #138, restored from git and trimmed.
Under `lg` the rail collapses under the tab bar as a disclosure.

### Chat tab

The thread, the progress strip and the box, exactly as built by `task-page-plan.md`, with the record taken out of it:

- A stage card that has finished shrinks to its title, its state, its duration and its summary, with an "Open in Runs" link that switches to the Runs tab at that stage.
  The transcript, the model, the attempts, the check rounds and Rerun from here leave the Chat card; they are on Runs.
- A stage card that is working keeps its face line, its activity line, the live frame and the live transcript.
  That is the one place a person watches Friday work.
- The Review card keeps "what changed" (the stage summaries), the PR link, Approve and Ask for changes.
  Its evidence block becomes a "See the evidence" link to the Evidence tab and its diff becomes a "See the code" link to the Runs tab.
- The Plan card is unchanged: overview, questions, one-click approve, "Change something" focuses the box.
- Two bugs seen on the live instance are fixed here.
  A message sent from the box appears twice in the live transcript, once as "Jwal: text" and once as ": text" with an empty name; the second line goes.
  A step that is working shows "0 attempts"; a working step shows the attempt it is on, and a finished step shows how many it took.

### Spec tab

The ask as the person wrote it: the spec rendered as Markdown with a Preview / Raw toggle, Edit in place, attachments as thumbnails, the version badge and History when the spec has more than one version.
Under it, the later additions (updates), then Subtasks with "waits for" chips and the New subtask button, then Ticket order, then dependencies.
Nothing about these changes on the server.

### Plan tab

The plan versions in a side list, newest first; the chosen version as the overview (headline, goal, what changes, decisions, risks, checks) or the full Markdown with a toggle; Edit as a Markdown editor.
When a plan gate is open, the same Approve / Change something / Abort card the Chat tab shows, calling the same endpoint.
An empty state before the Plan step has run: "No plan yet".

### Runs tab

A run selector at the top, newest first, one row per run: number, workflow, status, branch, duration, cost, context size.
For the chosen run: every stage with its title, state, model badge, attempts, duration from its `started_at` and `finished_at`, check rounds with their findings, Rerun from here on a finished run, and the transcript under a disclosure.
Then the diff, then Approve and Send back at the bottom when the run is in review.
A Launch box at the top for a task with no run, and Run again for a task whose last run has finished, both calling the same start the header calls.
The tab scrolls to a stage when asked to by an "Open in Runs" link.

### Evidence tab

Grouped by run, newest run first and open, earlier runs collapsed with a count.
Inside a run: the stage summaries, the storyboards with baseline pinning and Compare, and the loose evidence files.
One Re-verify bar sits above the groups, since the branch is re-recorded as a whole; asking for a change stays in the Chat box.
This is the `EvidenceTab` from before PR #138, restored from git and grouped.

### Activity tab

The audit log as it is, with three filter chips at the top: Everyone, People, Friday.

### Deep links

`?task=` stays.
`?tab=` is real again with the values `chat`, `spec`, `plan`, `runs`, `evidence`, `activity`.
`?at=` keeps meaning a place in the Chat tab: `at=plan` scrolls to the plan card, `at=review` to the review card, `at=composer` focuses the box.
The old values map once more: `tab=plans` to `tab=plan`, `tab=technical` to `tab=runs`, `tab=overview` and `tab=discussion` to `tab=chat`, `tab=technical&focus=composer` to `at=composer`.
An "Open in Runs" link from a Chat card sets `tab=runs` and an anchor the Runs tab scrolls to.

## Contract

The shell owns the tab state and the URL.
Every tab is a component that takes `TabProps` from `pages/task/tabs/types.ts` and nothing else.
That file is written first so the tabs and the shell can be built at the same time.

```ts
export type TabId = 'chat' | 'spec' | 'plan' | 'runs' | 'evidence' | 'activity';

export interface TabProps {
  data: TaskDetail;
  project: ProjectDetail;
  patch: (body: Record<string, unknown>) => Promise<void>;
  start: () => Promise<void>;
  starting: boolean;
  finish: (action: 'approve' | 'reopen') => Promise<void>;
  onOpenTask: (id: number) => void;
  onNewSubtask: () => void;
  depsByTask?: BoardData['depsByTask'];
  goTo: (tab: TabId, anchor?: string) => void;
  anchor: string | null;
}
```

Anchors are strings on `data-anchor` attributes: `run:<runId>`, `stage:<runId>:<index>`, `plan:<versionId>`, `evidence:<setId>`.
A tab that receives an `anchor` scrolls to that element once after it renders.

## The steps

All on one branch, `friday/task-tabs`, in the worktree `C:\Users\Jwal\Desktop\Friday-task-tabs`.
Steps 1 to 7 touch disjoint files and run at the same time.
Step 8 integrates them, step 9 verifies in a sandbox, step 10 writes the docs.

| Step | What | Files | Model |
|---|---|---|---|
| 0 | This document, the worktree, `tabs/types.ts`, a stub for every tab so the shell compiles | `docs/`, `pages/task/tabs/` | the session |
| 1 | The shell: `TaskModal.tsx` becomes header, tab bar, tab panel and rail; `tabs/TabBar.tsx`; `tabs/chat/ChatTab.tsx` holds the strip, thread and box moved out of the modal; `rail/` restored from git and trimmed; the Details sheet and the menu item deleted; `?tab=` and `?at=` in `Board.tsx`; the modal test rewritten | `TaskModal.tsx`, `tabs/TabBar.tsx`, `tabs/chat/`, `rail/`, `header/`, `hooks.ts`, `DetailsSheet.tsx`, `pages/board/Board.tsx`, `pages/TaskModal.test.tsx` | opus |
| 2 | Spec tab | `tabs/spec/` | sonnet |
| 3 | Plan tab | `tabs/plan/` | sonnet |
| 4 | Runs tab | `tabs/runs/` | opus |
| 5 | Evidence tab | `tabs/evidence/` | sonnet |
| 6 | Chat cards trimmed and the two bugs | `thread/`, `Transcript.tsx` | sonnet |
| 7 | Activity tab with filter chips | `tabs/activity/`, `ActivityTab.tsx`, `activityText.ts` | haiku |
| 8 | Integration: the four gates, fixes, one commit per step | everything | the session |
| 9 | Sandbox pass on a copy of the live database on port 4622, every tab screenshotted at desktop and phone widths | scratchpad | sonnet |
| 10 | `docs/architecture.md` section 4 | `docs/` | haiku |

**Status:** Steps 0 to 8 landed on friday/task-tabs on 2026-09-06; the sandbox pass and docs followed.

Agents never commit; the session gates and commits each step.

## Verification

Every step: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, all green.

The whole program, once: a sandbox copy of the live database (`VACUUM INTO`, every running or waiting run canceled, `auto_run = 0`, `verification = NULL`, no pending follow-ups) on port 4622, driven with Playwright, each tab screenshotted for a task with several runs, a task in review, a task waiting on a plan gate, and a task not started, at desktop and phone widths.

After the merge, on the live instance: open a task with more than one run, count the runs on the tab badge, open Runs and find the transcript, open Evidence and find a storyboard, open Spec and find the ask.

## Out of scope

- A Discussion tab; the read-only agent stays behind "Ask a question instead" in the box menu.
- Diffs between spec versions and between plan versions; a later plan, since no task has edited its spec yet.
- Unread counts on the Chat tab; the dot for "needs you" is deterministic and enough for now.
- Renaming stage titles, the whiteboard, product tasks.
