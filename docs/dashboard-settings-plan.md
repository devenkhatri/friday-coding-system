# Dashboard and Settings Plan

The dashboard is Friday's landing page, and today it shows three things: a greeting, the questions waiting on the person, and one card per project with status counts.
When nothing is waiting, which is most of the time, the page is a row of cards over two thirds of empty screen, while the instance holds run, spend, health, and activity data that nobody sees without opening a project.
Settings is one 3400px scroll of nine unrelated sections with a single Save button at the very bottom.

This plan turns the dashboard into the place where a person learns in five seconds what is happening and what needs them, and turns Settings into a tabbed page where each tab saves itself.
It ships as stacked PRs, foundation first, and each phase has an exit criterion.

## What the live instance shows today

Observed on 2026-09-05 against the running instance, both themes, at 1366px.

Dashboard:

- Five project cards, no runs in flight, nothing waiting, so the page reads "Nothing is waiting on you" and stops.
- Cards show status counts as inline text, so a project with 87 done and 0 elsewhere looks the same as one with 10 running.
- Spend, plan limits, failed runs, open incidents, pull requests awaiting merge, and recent activity are all in the database and none of it is on the page.
- The dashboard query lives in `routes/projects.ts`, which breaks the rule that routes hold no domain logic.

Settings:

- Nine sections in this order: System doctor, GitHub accounts, Users, Marketplace, Claude models (with usage tiles inside it), Google sign-in, GitHub OAuth, Remote access, Desktop app, Network, then Save.
- One Save button at the bottom covers Marketplace, models, Google, GitHub, and Network, while Users, GitHub accounts, and the tunnel save instantly.
  Nothing marks a field as unsaved, and a person editing Network scrolls past 3000px to find Save.
- The Users list holds nine "Test Owner" accounts with `@example.com` addresses, left behind by test runs from before `db/connection.ts` guarded the live database.
  They carry the owner role, and the remove button only renders for non-owners, so the UI cannot clean them up.
- The GitHub accounts section shows a spinner for several seconds on every visit because the request path shells out to `gh`.
- The doctor re-runs every CLI check on every visit (`staleTime: 0`), so the page loads slowly and the result is gone the moment you navigate away.
- The usage tiles and plan-limit bars are the most useful thing on the page and they are buried inside "Claude models".
- The Google sign-in subtitle hardcodes `http://localhost:4520`, while the GitHub subtitle next to it uses `location.origin`.
- Theme, accent colour, notifications, and password live in the avatar popover, and the Settings link is hidden from members, so a member has no settings page at all.
- Project settings has the same shape at 1370 lines: General, Verification, Connected tools, Pushes as, GitHub connection, Repositories, Members, Labels, Export and import, Danger zone, in one scroll.

## Decisions already made

- The dashboard stays the landing page and never becomes a Kanban.
  Project boards keep their own routes.
- Project cards do not show cost.
  Spend is an instance-level number for admins, shown in the stat tiles and the Usage tab, and a project's own total stays in its settings.
- Everything on the dashboard is scoped to projects the person is a member of, exactly as the waiting list is today.
  Instance-wide numbers (spend, plan limits, doctor health) appear only for instance admins.
- The dashboard is one request, `GET /api/dashboard`, returning one payload declared once in `packages/shared/src/api.ts`.
  Sections poll nothing themselves; the existing live event stream invalidates the query, and the usage tile keeps its own 15 second refetch because spend does not emit events.
- Doctor and GitHub roster results are cached server-side and refreshed on boot, on a timer, and on explicit Re-check.
  A page visit reads the cache and never shells out.
- Settings tabs are routes (`/settings/:tab`), so a tab is linkable and the doctor's "Manage accounts" link becomes a real navigation rather than an anchor.
- Every settings tab saves its own fields, with a sticky "Unsaved changes" bar that appears when a field differs from what the server holds.
  Fields that need a restart say so in place instead of in a toast.
- Both pages split into folders with a barrel at the old path, following `pages/task/` and `pages/board/`, because each will pass 400 lines.

## Phase 1 - Dashboard service and payload

Ships alone, with the web unchanged, so the page keeps working while the payload grows.

### 1a. Move the query out of the route

New file `packages/server/src/services/dashboard.ts` exporting `getDashboard(user)`.
`routes/projects.ts` keeps only the handler that calls it and responds.
The existing behaviour (projects, counts, members, last activity, waiting questions) moves over unchanged, with the route test in `routes/projects.test.ts` still green.

### 1b. Extend the payload

Add to `DashboardProject`:

- `open_prs`: runs in `review` with a `pr_url`.
- `running`: runs in `running` or `waiting`.
- `failed`: runs in `failed` whose task is not `done`.

Add to the payload, each list scoped by membership and capped:

- `running`: up to 20 rows of run id, task ref, project, workflow name, current stage id and index of total, started at, cost so far.
- `review`: up to 20 tasks in `review`, with their PR URL and how long they have waited.
- `failed`: up to 10 runs in `failed`, with the error's first line and whether an incident is open.
- `activity`: the last 25 `task_activity` rows across accessible projects, with actor, task ref, and project.
- `stats`: `running`, `waiting`, `review`, `failed`, `done_today`.
- `usage`: the existing `ClaudeUsage` shape, present only for instance admins.
- `health`: the cached doctor summary, present only for instance admins: `ok`, and the failing or warning checks by id, label, and hint.

Types are declared once in `packages/shared/src/api.ts` as `DashboardPayload`, `DashboardRun`, `DashboardReviewItem`, `DashboardFailure`, `DashboardActivity`, and `DashboardStats`.

### 1c. Cached doctor

`services/doctor.ts` gains `getCachedDoctor()` and `refreshDoctor()`.
Boot runs it once after listen, a 10 minute timer refreshes it, and `GET /api/doctor` returns the cache with a `checked_at` field.
`POST /api/doctor/refresh` (instance admin) runs the checks now and returns them, and the Settings Re-check button calls that.
The same treatment applies to `services/githubIdentity.ts` for the account roster.

### Exit criterion

`services/dashboard.test.ts` covers each list with the shared fixtures, including that a run in a project the user is not a member of never appears, and that `usage` and `health` are absent for a member.
All four checks pass and the live dashboard renders exactly as before on the new payload.

## Phase 2 - Dashboard page

### 2a. Layout

`pages/dashboard/` with a barrel at `pages/Dashboard.tsx`:

- `Header.tsx`: greeting plus one sentence built from `stats`, for example "3 running, 1 waiting on you, 2 ready to merge".
- `HealthBanner.tsx`: rendered only when `health.ok` is false, one line per failing required check with its hint, linking to Settings.
  Warnings do not show here.
- `NeedsYou.tsx`: replaces the waiting strip.
  Three groups, each rendered only when non-empty: questions (existing rows), ready to merge (task, PR link, waited for), failed (task, error line, a "Retry" that reuses the board's existing rerun action).
  The whole section is omitted when all three are empty, and the header sentence says so.
- `StatTiles.tsx`: four tiles in one row: Running now, Waiting on you, Ready to merge, Done today.
  Admins see a fifth tile, Spend today, with the tightest plan limit bucket as a bar under the number.
  `UsageTiles` and `LimitBar` move from `SystemSettings.tsx` to `components/usage.tsx` so both pages share them.
- `LiveRuns.tsx`: a table of running runs: task, project, workflow, stage n of m, elapsed, cost.
  Rows link to the task's Technical tab.
  Elapsed ticks locally once a second from `started_at`, and stage changes arrive through the live invalidation.
- `ProjectCards.tsx`: the existing grid, with a thin segmented status bar (backlog, ready, running, waiting, review, done in the existing status colours) above the counts, an open PR count when non-zero, and a red dot when `failed` is non-zero.
- `ActivityFeed.tsx`: the last 25 activity rows as a single column to the right of the cards on wide screens and below them on narrow ones.
  Each row is actor, verb, task ref, project, time ago.

Widths: the page grows from 1060px to 1200px so the tiles and the feed column fit at 1366px without wrapping.
Below 900px everything stacks in one column.

### 2b. Live refresh

`live.ts` already invalidates queries on state events.
Confirm `['dashboard']` is in the set for task and run events, and add it if not.

### Exit criterion

Web tests through `userEvent` cover: the banner appears only for failing required checks, the needs-you section is absent when empty, a member never sees the spend tile, and a running row links to its task.
Screenshots of the live instance in both themes at 1366px and 390px show no clipped tile, no horizontal scroll, and the feed aligned with the card grid.

## Phase 3 - Settings shell and fixes

### 3a. Tabs

`pages/settings/` with a barrel at `pages/SystemSettings.tsx`, and the route becomes `/settings/:tab?` defaulting to `health`.
Desktop shows a left rail of tabs inside the page (the app sidebar stays as it is), mobile shows a horizontal scrolling tab strip, matching `ProjectShell`.

Tabs and their contents:

- Health: doctor (cached, Re-check refreshes), GitHub accounts, Desktop app and update.
- People: users and invite links.
- Agents: Claude models, API key, sync, reset.
- Usage: the shared usage tiles and plan limits, plus a per-project spend table for today, 7 days, and 30 days.
  The table needs `GET /api/usage/projects`, a small addition to `services/usage.ts`, which also takes the day-scoped queries out of `routes/system.ts`.
- Integrations: Marketplace registry, Google sign-in, GitHub OAuth.
  The Google subtitle uses `location.origin`.
- Access: Network and Remote access tunnel.
- Personal: theme, accent, notifications, change password.
  This tab is visible to every user, and the Settings link in the sidebar shows for everyone, opening on Personal for members and Health for admins.
  The avatar popover keeps Sign out and a link to Personal.

### 3b. Save model

Each tab owns its fields.
A `useSettingsDraft(keys)` hook holds the draft, compares it to the server copy, and exposes `dirty`, `save`, and `reset`.
A sticky bar at the bottom of the tab shows "Unsaved changes" with Save and Discard while `dirty` is true.
Navigating away with unsaved changes asks first.
Fields whose change needs a restart (LAN) show "applies after restart" beside the field, and the toast says only "Saved".

### 3c. Users

Owners can change another user's role, including demoting an owner, and can remove any account except their own and except the last remaining owner.
`DELETE /api/users/:id` and a new `PUT /api/users/:id/role` enforce both rules server-side.
With that in place the nine test accounts are removed from the live instance through the UI, once, by hand.

### 3d. Models list

The models list becomes a compact table with alias, model id, and a remove action, half the height of today's row list.

### Exit criterion

Every existing `SystemSettings.test.tsx` case passes against the tabbed page, plus new cases for the dirty bar, owner demotion, last-owner protection, and the Personal tab for a member.
The Settings page renders in under 300ms on the live instance because nothing shells out on load.
The live Users list holds only real accounts.

## Phase 4 - Project settings tabs

Same shell, applied to `ProjectSettings.tsx`:

- General: name, prefix, folder.
- Runs: auto-run, concurrency, budget, plan approval, spend total.
- Verification.
- Repositories: repos, pushes as, GitHub connection.
- Tools: connected MCP tools.
- People: members and labels.
- Data: export, import, danger zone.

Routes become `/projects/:projectId/settings/:tab?`.
Every existing `ProjectSettings.test.tsx` case passes and the file splits into `pages/projectSettings/` under 400 lines each.

## Execution

Phases 1 and 3a to 3c are design-heavy and run on the session model.
Phase 2 sections, 3d, and the whole of phase 4 are mechanical once the shell exists and fan out to sonnet agents, one per file, with the session model reviewing and committing.
No agent commits, stashes, restarts the live instance, or rebuilds the web bundle.

## What landed (2026-09-05)

All four phases shipped on branch `friday/dashboard-settings`, built in the `Friday-dashboard` worktree, in two waves of agents plus a polish pass.
Where the code differs from the plan above, the plan above is the history and this section is the truth.

- Spend is not in the dashboard payload.
  The admin spend tile reads the existing `/api/usage` query with its 15 second refetch, because plan limits come from Anthropic and belong in one cached path, not two.
  `health` is in the payload, as `DashboardHealth` with only the failing checks, from the doctor cache.
- There is no run status `review`.
  A task enters review when its run finishes, so `open_prs` and the ready-to-merge list are tasks in `review` with a run carrying a `pr_url`.
- The cached doctor's first report after boot said "not checked yet" for MCP servers, because the probe it starts lands after the report is built.
  `computeReport` recomputes once when that probe settles, once per process, so the placeholder never waits for the 10 minute timer.
- The GitHub account roster is cached the same way as the doctor, with `POST /api/github/accounts/refresh` behind the Refresh button and a recompute after sign out.
- Folder entry files are named after the page (`pages/dashboard/Dashboard.tsx`, `pages/projectSettings/ProjectSettings.tsx`), not `index.tsx`, because on a case-insensitive filesystem `./dashboard` resolves back to `pages/Dashboard.tsx` itself.
  `pages/settings/index.tsx` is fine since nothing else is named `settings`.
- Rows in Needs you that carry a second control (a PR link, a Retry button) are `div`s with a stretched title link rather than anchors, since an anchor may not contain a button.
- Retry on a failed run posts to the same start endpoint the board's Rerun uses.
- Project settings gained a `Runs` tab (auto-run, concurrency, budget, plan approval, spend) split out of General, and the Data tab is admin-only so a member never sees an empty panel.
- Settings tabs report `dirty` to the shell through a small context in `pages/settings/draft.ts`; the rail asks before leaving a dirty tab and the browser warns on close.
  Sidebar links outside the rail do not ask, which is the known gap.
- The 400 line rule holds: the largest new file is `projectSettings/VerificationTab.tsx` at 301 lines.

Verified on a sandbox instance of the worktree (port 4620, a copy of the database with auto-run off, a running, a waiting and a failed run seeded) in both themes at 1366px and 390px, and the removal rules against its API: removing a test owner succeeded and removing yourself was refused.
Still to do by hand once this ships: remove the nine `@example.com` owner accounts from the live People tab.
