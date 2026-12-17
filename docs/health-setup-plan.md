# Friday health and setup plan

An assessment of the machine health system as of 2026-09-06, and an ordered plan to make it something a non-technical person can configure and finish on their own.
The plan is written so each phase is one pull request that lands green on its own, stacked in order on one branch.

## Where it stands

The health system is `services/doctor.ts`, the Health tab in system settings (`pages/settings/Health.tsx`), and the dashboard banner (`pages/dashboard/HealthBanner.tsx`).
It runs eight checks: Node, Git, Git identity, Claude Code, GitHub CLI, the flow browser, Android, and MCP servers.
Every check is a diagnosis with a hint, and every hint is a command to type into a terminal.

| Check | What the person is told to do today |
|---|---|
| Git | Install Git and make sure it is on PATH |
| Git identity | Run `git config --global user.name "..."` and `user.email "..."` |
| Claude Code | Install Claude Code from a website and run `claude login` |
| GitHub CLI | Install gh and run `gh auth login` |
| Browser for flows | Run `npx playwright install chromium` |
| Android for flows | Install Android Studio, set `ANDROID_HOME`, create an AVD |
| MCP servers | Run `claude mcp add` |

The two buttons the page has open a console window on the machine and ask the person to finish there and press Re-check.
The words on the page are engineer words: System doctor, OK, FAIL, WARN, PATH, CLI, AVD, MCP.
The Claude row only knows whether the binary runs, not whether anyone is signed in, so "installed but signed out" reads as healthy until the first run fails.

### What the CLIs can do headlessly

Both sign-ins were probed from a process with no terminal on 2026-09-06.

`gh auth login --web --hostname github.com` prints a one-time code and the device URL on its first two lines, then polls GitHub until the person finishes in the browser:

```
! First copy your one-time code: A404-D78E
Open this URL to continue in your web browser: https://github.com/login/device
```

`claude auth login` (Claude Code 2.1.241) prints the sign-in URL, tries to open a browser, then waits on stdin for the code the browser shows at the end:

```
Opening browser to sign in…
If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&...
Paste code here if prompted >
```

`claude auth status` prints JSON with `loggedIn`, `authMethod` and `email`.

So both sign-ins can be driven from Friday: spawn the command, parse the URL and code off its output, show them in the page with an Open button, and for Claude write the pasted code to the child's stdin.
No terminal window is needed, and no OAuth App has to be registered first, which is what the existing GitHub OAuth connection in `routes/github.ts` requires.

### Installers

Windows has winget; the installer script `install.ps1` already uses it for Git (`Git.Git`), Node and gh (`GitHub.cli`).
Claude Code has a native installer for every platform: `irm https://claude.ai/install.ps1 | iex` on Windows, `curl -fsSL https://claude.ai/install.sh | bash` elsewhere.
It puts the binary in `~/.local/bin`, which the server's PATH may not carry, so the resolver has to look there too.
The flow browser is one Playwright command, `playwright install chromium`, run from the e2e package.
On macOS and Linux, Git and gh need Homebrew or a package manager with sudo, which Friday cannot drive silently; those steps say so and hand over the exact command for the person to run themselves.

## Design

### The setup service

`services/setup/` owns every action the Health page can take.

- `steps.ts` is the catalogue: for each `SetupStepId` (`install-git`, `install-claude`, `install-gh`, `install-browser`, `sign-in-claude`, `sign-in-github`), the command to run on this platform, or the reason it cannot run here and the command to run by hand instead.
- `jobs.ts` runs one step at a time as a child process.
  A job keeps the last lines of output, the prompt it parsed (a URL, a code, whether it wants input), its status, and its exit code.
  It is in memory only: an install that was running when the server restarted is simply gone, and the doctor says what state the machine is in now.
  When a job ends, the doctor cache is refreshed and the GitHub account roster is invalidated, so the page never has to press Re-check.
- `services/gitIdentity.ts` reads and writes the global Git name and email.

Routes live in `routes/setup.ts`, all instance-admin only:

| Route | What it does |
|---|---|
| `GET /api/setup` | The platform, which steps are available here, the active job if any, and the Git identity |
| `POST /api/setup/steps/:step` | Starts the step; 409 while another job runs |
| `GET /api/setup/jobs/:id` | The job, polled by the page once a second while it runs |
| `POST /api/setup/jobs/:id/input` | Writes a line to the job's stdin (the Claude code) |
| `POST /api/setup/jobs/:id/cancel` | Kills the job's process tree |
| `PUT /api/setup/git-identity` | Writes name and email to the global Git config |

Polling was chosen over a new SSE message type because a job lives for seconds to a minute, one admin watches it, and an unscoped `state` event would refetch every query on every output line.

### The doctor

`Check` gains a `group` (`agents`, `github`, `verification`, `tools`) so the page can head rows by what they unlock rather than by tool name.
Labels, details and hints are rewritten for a person who does not know what a CLI is: no PATH, no AVD, no command lines in a hint.
The Claude row reads `claude auth status` and distinguishes not installed, installed but signed out, and signed in as an address.
The Git identity row prefers the person's own name and email from their Friday account as the suggestion.

### The Health tab

`pages/settings/health/` replaces the single file.
Rows are grouped under plain headings: Run tasks, Push and open pull requests, Verify in a browser or on a phone, Connected tools.
Each row has one of three states, Ready, Needs attention, Optional, and a button that does the fix in place: Install, Sign in, Set up, or a small form for the Git identity.
A running step shows its progress in a panel under the row; a sign-in shows the code, an Open button, and for Claude a field to paste the code into.
When a step finishes the checks re-run on their own.
Where a step cannot run silently on this platform the row says why, shows the command in full, and offers a button that copies it.

### First-run setup

After the owner account is created, the person lands on `/setup`, a full-page version of the same checklist: required rows first, then recommended, then optional, with a Go to Friday button that is enabled as soon as the required rows are Ready.
The dashboard banner for a failing required check points at that page.
The page is reachable at any time from the Health tab, so a person who skipped it can come back.

## Phases

### Phase 0: foundations (server)

Two parallel steps on disjoint files, plus the shared types written before either starts.

- 0a: `services/setup/` (steps, jobs), `routes/setup.ts`, the mount in `index.ts`, tests for the job runner with a stubbed `spawn` and for the routes through `withApp`.
- 0b: `services/claude.ts` gains `authStatus()` and a `~/.local/bin` fallback in `resolveClaudeBin` with a reset for after an install; `services/doctor.ts` gains groups and plain-language copy and reads the auth status; tests updated.

### Phase 1: the Health tab

The grouped checklist, the step runner panel, the Git identity form, the copy-the-command fallback, and tests through `userEvent`.
The old `pages/settings/Health.tsx` path re-exports from the folder.

### Phase 2: first-run setup

The `/setup` route, the redirect after workspace creation, the banner link, and tests.

### Phase 3: verification

A sandbox copy of the live database on a spare port, every state of the page screenshotted, both sign-ins exercised for real on this machine, and the polish those screenshots find.

### Later, not in this pass

- A catalogue of known MCP servers with an Add button, and in-app sign-in for the ones that need it.
- Bundling Git, Claude Code and the browser with the desktop app so only the two sign-ins remain.
- An API key path for Claude next to the account sign-in, as the agent providers plan calls for.
- Trimming `install.ps1` and `install.sh` to bootstrapping only once the page can install the rest.

## Decisions already made

- Sign-ins are driven headlessly through the CLIs' own device flows, not through a Friday-registered OAuth App: nothing to configure first, and the credentials land where the CLIs expect them.
- Jobs are in memory and one at a time; there is no jobs table.
- Progress reaches the page by polling, not SSE.
- Steps that need sudo or a package manager Friday cannot drive hand the command to the person instead, and the page says so rather than pretending.
- Friday never opens a console window of its own, on any platform.
A window it spawns lands behind the browser, shows nothing on a machine reached over the tunnel, and puts the one thing that matters - gh's one-time code, Claude's paste prompt - where the page cannot read it.
Anything Friday can run streams into a panel on the page instead; anything it cannot is handed over as text.
- Android stays a manual, optional row: Friday does not install Android Studio.
