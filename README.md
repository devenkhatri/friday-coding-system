# Friday AI Workplace

The workshop that runs while you are away.
Friday is a self-hosted software factory:
a task board whose tickets are executed, not worked on, by AI agents running on your own machine.
Humans define workflows, start tasks, and answer multiple-choice questions when an agent genuinely needs a decision.

```
ticket -> workflow -> git worktree -> staged Claude agent sessions
       -> MCQ pause/resume on the ticket -> commit -> PR (or local diff review)
       -> reflection writes lessons into three-tier memory
```

## Requirements

- Node.js 22+
- Git, with `user.name` and `user.email` configured
- Claude Code CLI installed and logged in on this machine (`claude login`); agents run on that account
- Optional: GitHub CLI (`gh`) authenticated, for the PR step; repos without a remote skip it gracefully

## Install (one command)

Windows (PowerShell):

```
powershell -ExecutionPolicy Bypass -File install.ps1
```

macOS / Linux:

```
bash install.sh
```

The installer checks prerequisites (installing what it can), clones and builds Friday, and creates a clickable **Friday** launcher - Desktop and Start Menu shortcut on Windows, a `friday` command plus an app-menu entry or `~/Applications/Friday.command` elsewhere.
Clicking it boots the server hidden (or finds it already running) and opens the app.
`-AutoStart` on Windows also launches Friday at login.

## Desktop app

Friday also ships as a native desktop app (`packages/desktop`, Electron): the same UI in its own window, a tray icon, a global hotkey (`Ctrl+Shift+Space`) that opens the assistant listening, an always-on **"Hey Friday"** wake word, launch at login, and a one-click installer that updates itself from the private repo's GitHub releases.
The server runs inside the app (bundled into one file), so the user installs nothing else; data lives in the OS user-data folder.

```
npm run desktop         # build web + server + shell, then launch the app from this checkout
npm run dist:desktop    # produce the installer for this OS in packages/desktop/release/
```

Releases are cut by tag: bump the version in `packages/desktop/package.json`, commit, then `git tag v0.3.1 && git push --tags`.
The `Release desktop app` workflow builds the Windows, macOS and Linux installers, creates the GitHub release with notes generated from the merged pull requests, and uploads everything; installed apps see it within a few hours (or via tray → Check for updates).
A commit on `main` alone updates nothing installed; only a release does.
The app shows the release notes in its own dialog and updates on one click, restarting itself; active runs reattach.
Because the repository is private, each install needs a fine-grained GitHub token for it with read-only Contents permission, entered once when the dialog asks (or in Settings → Desktop app); it stays on that machine and is only sent to GitHub.
`npm run release:desktop` with `GH_TOKEN` set still publishes from a checkout by hand.
If you launch the app from a terminal, make sure `ELECTRON_RUN_AS_NODE` is not set (some editors set it), or Electron starts as plain Node and exits.

Voice inside the desktop app is fully offline: Silero voice-activity detection cuts the microphone into utterances and Whisper (via transformers.js, on WebGPU when the machine has it) transcribes them; the model downloads once on first use and is cached.
A browser without speech recognition uses the same engine for the conversation, minus the wake word.

## Quickstart (from a checkout)

```
npm install
npm run build        # builds the web app
npm start            # http://localhost:4520
```

Or just: `node scripts/launch.mjs` - the same smart launcher the shortcuts use.

First visit shows a setup screen that creates the owner account.
From the dashboard, create a project (or the demo project) and open its board.
`npm run doctor` checks the environment from the terminal.

Once the workspace is set up, write it down:

```
npm run seed -w @friday/server -- --export   # projects, repos, members and labels -> data/seed.yaml
npm run seed -w @friday/server               # apply that file; create-only, safe to repeat
```

The file is read at every boot, so a machine with an empty database is one restart
from being itself again. Nothing already in the database is overwritten - only the
difference is reported. See `packages/server/seed-data/example.yaml` for the shape.

For UI development: `npm run dev:server` and `npm run dev:web` (Vite on 4521 proxies /api to 4520).

## Docker

Friday can run as a single self-contained container (Express server + built React SPA + embedded `node:sqlite` database + Git + GitHub CLI + Claude Code CLI) with persistent Docker volumes for state, projects, memory, and CLI credentials.

### 1. Configure environment

Copy the Docker environment template and adjust values such as `GIT_USER_NAME`, `GIT_USER_EMAIL`, or `ANTHROPIC_API_KEY`:

```bash
cp .env.docker.example .env
```

Set `INSTALL_PLAYWRIGHT=true` in `.env` if you want Chromium pre-installed inside the image for automated web verification stages.

### 2. Build and start

```bash
docker compose build
docker compose up -d
```

Open `http://localhost:4520` in your browser and complete the initial owner account setup screen.

### 3. Authenticate Claude and GitHub (first-time initialization)

If you did not supply `ANTHROPIC_API_KEY` in `.env`, sign in to Claude Code inside the running container (credentials persist in the `friday_claude` volume):

```bash
docker compose exec friday claude login
```

Optionally authenticate the GitHub CLI for pushing branches and opening pull requests (credentials persist in `friday_gh`):

```bash
docker compose exec friday gh auth login
```

### 4. Useful Docker commands

```bash
docker compose logs -f friday                              # stream server logs
docker compose exec friday npm run doctor                  # check container toolchain and auth status
docker compose exec friday npm run seed -w @friday/server  # apply /app/data/seed.yaml
docker compose down                                        # stop containers (volumes are preserved)
docker compose up -d --build                               # rebuild and restart after code changes
```

## What's inside

**Accounts and roles.**
Email/password login with sessions; multi-user with owner/admin/member roles; per-project membership; invite links.
Google sign-in activates automatically once OAuth credentials are added in Settings.

**GitHub, per project and per person.**
An instance admin registers one GitHub OAuth App in Settings > GitHub (callback `http://localhost:4520/api/github/callback`).
After that, connecting is one button in a project's settings: click, sign in on GitHub, done.
The connection is per project and per user, so two projects can hold two different accounts, and a teammate who opens the same project connects their own account before anything is fetched for them.
Friday only ever clones and pulls with the token of the person who asked, so you reach exactly the repos your own account can reach - no more, and never through somebody else's.
Once connected, **Include repos** lists everything that account can see and adds the ones you pick to the project.
Including a repo clones it into the project folder; pressing sync again fast-forwards the clone that is already there.
A repo you already keep somewhere else on the machine can be given a **reference path** instead: Friday updates it where it lives and never clones a second copy into the project folder.
A repo whose reference path is not a git repository is refused, and one that tracks a different remote is accepted with an "origin mismatch" badge rather than being pulled silently.
A repo your account cannot reach stays visible in the project's list, greyed out and marked "no access", so the project's shape reads the same for everyone even when access does not.

**Which GitHub account a project pushes as.**
The GitHub CLI can hold several accounts at once - `gh auth login` once per account - and Project Settings > **Pushes as** picks which of them a project acts as.
Everything outward-facing then goes out as that account: the push, the pull request, and the commits themselves, which are authored with that account's name and its GitHub address so they are attributed to it rather than to whoever the machine belongs to.
It is a property of the project, not of whoever pressed the button, so the runs the scheduler starts unattended land as the same account.
Two projects on one machine can therefore be two different people on GitHub, and Friday never runs `gh auth switch`: the account is handed to each command, so whichever account you use in your own terminal is left exactly as it was.
Leaving it on **Machine default** keeps the old behaviour of following gh's active account.
A project pinned to an account that is later signed out of `gh` does not quietly push as somebody else - the run stops and says so, and Project Settings shows the same warning.
An instance with no OAuth App registered uses this account for browsing and cloning repos too, so Friday is fully usable without registering one.
(A repo whose `origin` is an SSH remote pushes over SSH under whatever key is configured; its commits and its pull request still carry the chosen account.)

**Project folders, and the repos inside them.**
A new project is given a folder - chosen from a real folder dialog, the OS one inside the desktop app and a browser of the machine's folders in a tab - or left blank to use Friday's default slot under `projects/`.
That folder is where the project's repos are cloned and where its project memory lives, so it is chosen at creation and shown read-only afterwards.
Choosing it also looks inside: every git repository in that folder, up to three levels down and skipping dependency and build trees, comes back as a checklist on the create form with everything already ticked.
So a folder that already holds a dozen checkouts becomes a project with a dozen repos in one click, rather than one add-a-repo round trip per repo.
One of them is marked as the project's default - the repo a new task starts on unless the ticket says otherwise, and the one an unattended run picks.
The star on each row in Project Settings > Repositories moves it later.

**Dashboard landing.**
Project cards plus a cross-project "Waiting on you" strip, so pending agent questions are never buried.

**Per-project Tasks page (Kanban).**
Each project has its own Tasks page (a Kanban board) at `/projects/:id/board`.
Columns: Backlog, Ready, Running, Waiting on You, In Review, Done.
Running and Waiting are managed by Friday; the rest are drag-and-drop.
Filters by assignee and label; tickets support priority, assignee, labels, and subtasks.
The new-task form has two modes.
**Manual** is the full form plus an **Improve with AI** button: a cheap agent rereads your rough draft against the project's repos, workflows, and labels, then rewrites the title and description into a spec an agent can execute and fills in priority, workflow, repository, and labels to match.
**Auto** asks one question - what you want done - and has the same agent write the whole ticket, then shows you the filled-in form to review.
Either way the AI only fills the form: nothing is saved until you press Create, and the assignee stays yours.
The description is the spec the agent executes, so it is Markdown: the field carries the same **Preview** / **Raw** toggle as the plan viewer, with raw as the default because this is where the source gets written.

**The Done archive.**
Finished tasks live in the board's Done dialog, which is a wide, filterable list rather than a scroll.
It filters by free text over title and description, by a sort (finished newest or oldest, title, priority), by a date range, and by type - the workflow each task actually ran under, offered as the set of workflows present in the list.
The filters combine, and **Clear filters** puts the whole list back.
Approval removes a task's worktree but keeps its branch, so a finished task is not frozen: every row can rerun the workflow or send one small fix without leaving the dialog, and a fix revives the checkout from the branch and lands on the same branch and PR.
A branch that is genuinely gone - merged and deleted - refuses the fix and says so on the ticket instead of pretending to queue it.

**Fix conflicts.**
A pull request that has drifted behind its base is the instruction people retype most often, so it is a button rather than a sentence.
Any task with a PR carries **Fix conflicts** on its ticket, on its row in the review inbox, and on its row in Done.
It sends the same conflict-resolution instruction a person would have typed into Quick change, to the same one-session revise on the same branch, so the existing PR just gains the merge commit.

**Drafting in the background.**
Pressing Generate or Improve with AI records the draft and hands the screen straight back; the agent runs on the server, so nothing is blocked while it writes.
Each press shows up as a row at the foot of the board's Plan zone - below every real ticket, because a draft is not one yet - narrating what the agent is reading live off the event stream, with a small badge in the board's toolbar while any draft is running.
Because the work lives on the server rather than in an open request, you can reload the page, walk away, or start another ticket without losing it - and several drafts can be in flight at once.
When one lands, its row opens the new-task form pre-filled for the usual review-and-Create; a draft that fails hands your own words back so retrying costs nothing.

**Task detail tabs.**
Overview (description, comments, decision questions - readable by non-technical members),
Plans (every plan version a run has produced),
Runs (workflow start, stages, live transcript, a composer to steer it, diff, branch, PR, cost),
Activity (timeline of everything that happened).
Overview's **Spec** is Markdown and carries the same **Preview** / **Raw** toggle as the plan viewer, with preview as the default; **Edit** still writes the raw source.
Once a run has produced anything, Overview also carries an **Evidence** section: each finished stage's own plain-language summary, followed by whatever the run captured - screenshots, short screen recordings (mp4/webm), text output - shown inline rather than as files to go open.

**Plan viewer.**
When a run parks on a plan gate, the board's run strip carries a **View plan** button that opens the ticket straight on Plans, next to - not instead of - Approve, Request changes and Abort run.
A plan is Markdown, so **Preview** renders it and **Raw** shows the source; the toggle sits above the document and preview is the default.
When the plan stage led with one, a version opens on its **Overview** instead: headline, goal, changes, decisions, risks, and checks, so approving does not require reading the plan step by step - **Show full plan** reveals the document, **Show me overview** goes back.
While a plan is still awaiting your review you can **Edit** it: the raw source opens in an editor, and **Save plan** writes it back as that version's plan of record and logs the edit on the Activity timeline.
Once you have answered the gate, or the run has moved on, that version is history and turns read-only.

**Workflows, per project.**
Every project owns its workflows.
Four builtins (Feature, Fix, Quick and Investigate) are seeded as editable copies, and more - Refactor, Dependency upgrade, Release prep - are a click away in the marketplace; new ones are created in a visual builder with a YAML toggle, or imported/exported as YAML.
Each stage sets model, permission mode, allowed tools, gate (auto, agent, or human - nobody, Friday's counter agent, or a person confirms the hand-off), retries, turn and time budgets, and the stage prompt.
Stage cards collapse to a one-line summary and reorder by dragging their handle (or focusing it and pressing the arrow keys); the new order is what gets saved and what the YAML view shows.

**Checks.**
A stage with a `check` is not done when its agent says so: the check has to pass first.
A check is a `command` (one shell line run in the worktree, such as `npm test`), a `judge` (a fresh read-only session on a model of your choice that reads the diff, the task and the plan, and returns a pass or fail verdict with precise findings), or both; the command runs first and the judge only ever sees a green build.
A rejection goes back to the worker in its own session as its next brief, up to `rounds` times (default 2, at most 5); the same findings twice in a row stop the loop early, since another round would not converge.
When the rounds are used up, `onExhausted` decides: `fail` parks the run on the usual "Retry stage / Abort run" question, `human` parks it on the outstanding findings with "Accept as-is", "Give guidance" or "Stop", and `continue` lets the stage through with a note.
Rounds are their own budget, separate from retries, and a human answer never consumes either.
Every round is kept on the run, so a reviewer can read what was checked, what failed, and what changed.
The builtin Feature and Fix workflows judge their build stage this way, and carry on with a note when five rounds are not enough.
Checks replaced the earlier parallel stages (an implementer, a verifier and a test-writer at once); a saved or imported workflow that still says `kind: parallel` is converted on load - the implementer becomes the stage, the verifier its judge - so nothing needs editing by hand.

**Verify.**
The builtin Feature workflow ends its build with a stage that exercises the change for real and records what it saw.
A stage marked "Needs the product running" (`app: true`) gets the product started from the task's worktree first, following a recipe Friday works out by itself and saves on the project: the start command, an optional build command, the path that answers once it is up, and the environment it wants, with `{port}` and `{scratch}` standing in for the port Friday picks and a fresh data directory per run, so the branch under review runs beside the real instance and never touches its data.
The agent gets the product as `FRIDAY_APP_URL` (and the optional login as `FRIDAY_APP_USER` / `FRIDAY_APP_PASSWORD`), writes a flow for the task's user-visible behaviour under `e2e/friday/` with Friday's flow helper, and runs it with `friday-e2e run`: headless Chromium, the whole flow recorded, one still per step with password fields masked, and a manifest naming every step with its moment in the recording.
The stage's check is that same command, so a flow that fails goes back to the agent with the failing step; the evidence lands on the ticket as a storyboard (recording on top, steps as stills with their marks, a click on a step seeks the recording), and a rerun records a new set beside the old one.
There is no settings form for this: the first time a project's stage needs the product, a read-only discovery agent works out how to start it, how to keep it off real data and how to sign in, Friday test-starts the result, and only a recipe that started is saved.
A person is asked only when Friday is genuinely stuck ("Tell Friday what changed"), and the answer is kept so it is asked once per project, not once per run.
The recipe is the default proof, not a cage: when the change is not visible in the product Friday started - it lives in an API, a CLI or a migration, or the project's product is something Friday cannot start at all - the stage picks its own way to prove the behaviour (calling the API, running the CLI, reading the logs), attaches what it captured as evidence, and says in its summary why it verified it that way.
What it may not do is guess at something it was never given: a credential, an account or a permission it cannot obtain is asked of a person through the same in-run question flow, never invented.
Once flows are recorded, the Evidence tab offers **Re-verify** - the flows run again against the build as it is now, no agent, and a new set lands beside the old ones - and **Request changes**, which files a quick change and re-verifies on its own once the change has applied, so a reviewer goes from "this is wrong" to fresh evidence of the fix without leaving the tab.
Either way Friday says on the ticket what passed and, for a failure, which step.
**Generate evidence.**
A task that is already done takes **Generate evidence** in place of Re-verify, from the same bar and from the task's overflow menu, and one press is all a person has to decide: a branch that already carries flows re-records them exactly as Re-verify does, and a branch that never got as far as recording one gets a single agent stage that writes the first flow, commits it to the branch like a follow-up, and attaches the recording.
Either way the task reads as done again when it finishes, and a recording that fails, is stopped, or comes back with nothing to show says so as a comment on the ticket rather than ending quietly.
**Verify on device.**
The same stage works for a mobile app: a project whose product is an Android app gets its emulator (AVD), app id, and optionally a build command and the APK to install worked out by discovery from the emulators installed on the machine, and Friday boots that emulator headless for the stage, installs the branch's build on it, and hands the agent the device as `FRIDAY_DEVICE_SERIAL` and `FRIDAY_APP_ID` with `FRIDAY_APP_KIND=android`.
The flow helper drives it through adb - the UI hierarchy to find things by text, id or description, taps and typing, `screencap` for the still after every step and `screenrecord` for the recording - so nothing beyond the Android SDK is needed and it runs on Windows, where Maestro does not; the flow's body gets a `device` instead of a `page` and everything else, the manifest, the storyboard, re-verify and compare, is unchanged.
The doctor's "Phone emulator" check lists the emulators on the machine.
iOS needs a macOS worker and waits for the multi-system phase.
**Verify on the desktop.**
The same stage works for a Chromium-based desktop app (Electron and the like): the project gives a start command that hands the app a debugging port as `{cdpPort}` - `npm run desktop -- --remote-debugging-port={cdpPort}` - and Friday starts it from the worktree, waits for that port to answer, and hands the agent the app as `FRIDAY_CDP_URL` with `FRIDAY_APP_KIND=desktop`.
The flow helper attaches to the window that is already open instead of navigating to a URL, so a flow's body gets the same `page` and everything else is unchanged, except that a desktop flow records stills rather than a video: a window Playwright did not open cannot be recorded.

A recording with an earlier one of the same flow behind it offers **Compare**: the two sets step by step, stills side by side, with the steps whose still really changed marked (a cursor or a clock does not count), so a reviewer sees what the change did and what it should not have touched.
The doctor's "Browser engine for web and desktop apps" check says whether that engine is installed (`npx playwright install chromium` if not).

**Talking to a run while it runs.**
The Runs tab carries a composer under the live transcript, next to Cancel run: type something and it reaches the agent directly, landing at the next stage boundary.
This is separate from **Add to this task**, which amends the spec and asks whether to replan; the composer changes nothing about the plan, it just talks to whoever is working.
The board's run strip carries the same door in one place: its live activity line opens the ticket straight on the Runs tab with the composer already focused, so there is one input for a run, not a second box on the board itself.
The Discussion tab stays what it always was - read-only, and it never reaches a run - and its banner and its agent's own prompt point here instead of at Add to this task for anyone asking to steer one.

**Chat.**
A live conversation with the Claude CLI at `/projects/:id/chat`, alongside the autonomous runner.
Each session is a tab in the sidebar and runs in the project folder, so one chat reaches every repo in the project with full terminal access.
Three dials, all changeable mid-chat: the model, the effort (the same low-to-max ladder the whiteboard uses, for how hard it thinks per reply), and the mode - **Ask** to read and answer only, **Edit** to change files without asking each time, **Plan** to work the problem out and hand back a plan instead of code, **Auto** for no gate at all.
Replies are rendered Markdown - headings, tables, lists, code - while what you type is left exactly as typed, so your own asterisks and backticks stay punctuation.
Sessions resume the CLI's own session id, so context survives across turns and server restarts; transcripts land in `data/chats/`.
The compose box never blocks: a message sent while a reply is still running is queued, shown at the bottom of the thread until its own turn starts, and can be taken back before it does.
Queued messages run one at a time, oldest first, and keep going after a cancel, a failed turn or a restart.
While a turn is in flight a strip above the compose box shows what the agent is doing right now, how long it has been at it, and how many messages are waiting behind it.

**Whiteboard.**
The first tab of every project, at `/projects/:id/plan`: where a rough idea becomes a plan before it becomes tasks.
The page opens on one box - "What do you want to build?" - and pressing Enter starts the session; the agent names it for you from its first reply.
The agent does the thinking, not the asking: it reads the parts of the repos the idea touches, makes every decision it reasonably can (architecture, data model, sequencing, error handling, testing) and records each with a one-line reason in the plan, and asks you only what is genuinely your call - scope, priorities, user-facing choices with no clear winner.
Every question comes with a recommended answer and why, preselected, so agreeing is one click on **Go with the recommendations**; disagreeing is one chip or one line of your own.
Replies are short by contract: where the plan stands, what was decided this turn, then the questions - the detail lives in the plan documents, not in the chat.
The plan sits beside the discussion as a set of named markdown documents the agent revises in place turn over turn, reviewed through the same preview/raw toggle as a task spec; on a phone the two are a switch.
When the agent declares the plan ready, a **This plan is ready** card offers the breakdown; the button is always there in the header for anyone who wants it sooner.
A session picks a model and a reasoning effort (Low, Medium, High, Extra high, Max) as two independent controls, both changeable between replies; effort buys rigor (how much of the repo is read, how many failure modes are settled), never more questions - the cap is one question at Low and four at Max.
Whiteboard sessions are read-only and, like Chat, resume the CLI's own session id; transcripts land in `data/plans/`.
**Break down into tasks** resumes that same session, so the agent proposes tickets from the decisions it already holds, settling anything still open with a stated default; you edit or drop them in a review list, and the ones you keep are created on the Tasks page of the project the plan was written in.

**Marketplace.**
A community-run GitHub registry (see `marketplace-registry/` for the publishable scaffold and format).
Point Settings > Marketplace at a registry's raw URL to browse, preview, and import workflows; publishing is a pull request to the registry repo.

**Usage.**
Settings > Claude Models answers both halves of "how much have we used", for instance admins only.
The spend half is Friday's own: the cost the claude CLI reported for every agent turn, accumulated per run and chat session, today and all time.
The percentage half comes from the Claude subscription this machine is signed into - the rolling 5-hour session limit, the weekly all-models limit, and the weekly per-model limit - read from the same endpoint the CLI's own usage view reads, using its login.
Those percentages cover everything that login does, not just Friday, and a machine with no subscription login simply says so instead of showing a number Friday cannot know.

**Runner.**
Each run executes in a dedicated git worktree on branch `friday/<task>-<slug>`; agents never touch your checked-out branch.
Agents pause with `FRIDAY_QUESTION` markers; the run parks (consuming nothing) until a human answers on the ticket, then the exact session resumes.
Stage failures burn a retry budget and then ask the human; human answers never consume retries.
Friday commits, pushes, and opens the PR itself; it never merges.

**Memory.**
Three human-curable markdown tiers injected into every stage prompt:
project (`projects/<name>/.friday/memory/`, travels with the project), system (`memory/system/`), global (`memory/global/`).
Each tier is a folder of markdown files, so lessons can be split by topic; a tier written by an older Friday as a single file migrates into its `lessons.md` on first read.
A cheap reflection agent appends at most 3 deduplicated lessons to `lessons.md` after each run; the Memory page adds, renames, edits, and deletes files in any tier.
The Memory page's **Write to memory** box lets a human add a lesson by hand: pick a tier, type a rough note, and a cheap agent refines it into the same dated, attributed line the reflection agent writes, appended to that tier's `lessons.md` so a later run cannot tell it apart.
Memory only grows by appending, so **Optimize** rereads a whole tier with a cheap agent and rewrites it as a smaller set of topic files: duplicates merged, stale one-offs dropped, every future prompt cheaper.

**The assistant.**
A floating orb on every page (and `Ctrl+K`, the tray, the global hotkey, or "Hey Friday" in the desktop app) opens a conversation with Friday that can do everything the UI does: create, move and update tasks, start and stop runs, answer waiting questions, comment, approve, reopen, open pages and tasks, start or delete a whiteboard, or look something up and read it out.
Opened by voice it is a voice assistant, not a chat window: the mic stays open for the whole conversation, what you say appears as you say it, Friday answers out loud while already listening again, speaking over it cuts it off, and "that's all" ends it.
Beyond that list it can press what is in front of you: every turn carries the labels of the buttons, menu items, tabs and links on the current screen, so "open the task menu, then duplicate it" works on any page without a new entry per element - minus Friday's own panel, anything disabled or hidden, and destructive labels like delete or sign out, which stay behind the actions that confirm first.
It acts where you are, but it reads everywhere: ask about another project's board, a task in it by its written id ("how did PAY-7 go"), that task's whole history, a finished run stage by stage, a whiteboard's discussion and its documents, a project's workflows, repositories or memory, and it looks it up and tells you.
That reach is read-only and stops at your membership: no lookup changes anything, none of them returns an API key or a token, and none of them sees a project you could not already open.
The brain runs, in order of preference, on a configured Anthropic API key, on a warm long-lived `claude` process per user (about 1.7 s a turn on the machine's own login), or on a cold CLI call.
Inside the desktop app (and in browsers without speech recognition) the ears are fully offline: Silero voice-activity detection plus Whisper in the browser, with a model picker that includes multilingual models for Indian-accented English, Hindi and Hinglish, a microphone picker, a live level meter, and a forgiving "Hey Friday" that accepts the spellings Whisper produces.

**Learning how you speak.**
The assistant learns from being corrected.
"No, the other one", "I said P1", or "not that project" is recorded with what you said, what Friday did and what you meant; a cheap post-mortem turns it into an `assistant`-tier lesson about you ("says 'the auth thing': treat it as the OAuth login task") that goes into the brain's prompt on every later turn.
A lesson gains confidence each time a conversation goes through without a correction and loses it when the same thing is corrected again; at high confidence Friday acts on it without asking, at low confidence it confirms in one line.
The same store feeds the ears: your project, task, label and teammate names, plus confirmed phrasings, repair the transcript ("white bored" becomes "whiteboard", "fix o auth redirect" becomes the real task title), and every spelling Whisper has used for "Friday" is remembered.
Assistant lessons are yours alone: they never reach a run's stage prompt, and they appear first on the Memory page's Lessons tab as "about you", editable like everything else Friday learns.

**Learning from failures.**
Every failure signal a run produces is recorded as an incident: a stage that failed, a run that died, an abort at a gate, a budget stop, a failed follow-up, and the human signals too - "Request changes" at a gate, an edited plan, a reviewed task sent back with Reopen.
When the same task later succeeds, each open incident is paired with what fixed it.
A post-mortem agent then runs on any run that ended with unreflected incidents - whether it failed, was aborted, or succeeded after retries - and turns incident plus fix into a structured lesson: the situation it applies to, the symptom that identifies it, the rule to follow, which workflow stages and keywords it is scoped to, and a confidence.
Before every stage, lessons are ranked against that stage id, workflow, and the task's text, and only the few that match are injected as a "Known failures in this situation - must follow" block, ahead of the general memory dump.
A lesson that precedes a success gains confidence and a "helped" count; a failure that comes back while its lesson is active demotes that lesson, and the next post-mortem rewrites it; lessons nothing has needed for two months decay and eventually retire.
Human-written or human-edited lessons never decay.
A failure that recurs three times (weighted, so a human Reopen counts double) stops being a prompt problem: Friday opens a P1 ticket on its own project (the one whose repo is Friday itself, if present) proposing a workflow, tooling, or runner change, with the runs, the symptom, and the lesson that did not hold.
The Memory page's **Lessons** tab shows every lesson with its evidence and lets you edit, retire, restore, or delete it, and lists every recorded failure with what fixed it.

## Architecture

```
packages/web      React + Vite + TypeScript SPA (react-router, TanStack Query, Tailwind v4)
                  shadcn/ui primitives in src/components/ui, themed by the tokens in src/index.css
                  dark by default; the user menu toggles light and the choice is remembered
packages/server   Express 5 + TypeScript (run via tsx)
                  SQLite via node:sqlite (no native deps) at data/friday.db
                  services: runner, chat, planMode, claude (headless CLI driver), gitops, github, memory, doctor, marketplace, planLimits
data/             database, run, chat and plan transcripts (jsonl), worktrees
projects/         default project folders (repos cloned inside, project memory in .friday/memory/)
                  a project created with its own folder lives there instead
memory/           system + global memory tiers, one folder of markdown files each
marketplace-registry/  publishable community registry scaffold
```

The server binds to localhost by default; Settings > Network can expose it on the LAN for teammates (restart required).
The web UI is a SPA served by the same server; the seam between web and daemon is kept clean for the future cloud control plane (see PLAN.md).

## Safety model

- Run agents work only in disposable worktrees, with per-stage permission modes and tool allowlists from the workflow.
- Chat sessions are the deliberate exception: they work directly in the project folder, so they default to read-only tools and only get edit and write tools once you raise the session's permission level.
- Whiteboard sessions run in the same project folder but are always read-only, and they never write to the board on their own: breaking a plan down proposes tickets that a human reviews and confirms.
- Run agents never push and never touch other branches. One merge is sanctioned, INTO the task branch and never out of it: the "Sync with main" stage, which merges the latest base branch in (resolving conflicts) right before the PR is opened.
- Nothing merges into main without a human; the PR is opened for review.
- A GitHub token belongs to the person who connected it and to the one project they connected it to. It is never shared with another member, and it is passed to git as a per-command header scoped to github.com, so it never lands in a repo's `.git/config` for the next person to find.
- Every memory write is visible and editable; every run has a full transcript.
- Runs survive server restarts and crashes: agent processes are detached and write to files, and the server reattaches to them on boot. A run keeps going until a human stops it - per-run Cancel, or the board's Stop All button. Parked (waiting) runs likewise resume by session id.
