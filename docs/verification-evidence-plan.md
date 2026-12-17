# Verification Evidence Plan

After a feature is implemented, an agent drives the real product, a controlled browser for web projects or an Android emulator for mobile ones, records the flow as screenshots and video, and attaches the recording to the task as evidence.
The human reviews the evidence, asks for changes, and gets fresh evidence for the revised build.

Companion to [the workflow revamp plan](workflow-revamp-plan.md).
The verification stage is an ordinary stage with a `check`, so it plugs into the check loop from that plan.

## What already exists

- A stage result may carry an `evidence` array of files or captured text.
  The runner saves each item as a task attachment of kind `evidence`, capped at eight per stage, with paths confined to the worktree.
- Attachments already accept PNG, JPEG, WebP, GIF, PDF, text, and MP4 and WebM video, up to 25 MB each.
- The Evidence tab on a task lists the latest run's stage summaries and renders evidence, images inline and video with controls.
- Follow-ups ("Quick change") revise a task in its existing worktree from a human instruction, immediately when idle or queued while a run is live.
- The server honours `FRIDAY_PORT`, `FRIDAY_DATA_DIR`, and `FRIDAY_DB_FILE`, so a second, isolated Friday can run from a worktree.
- Agents run headless with the tool registry narrowed and MCP disabled, so browser control has to be either a script the agent runs through Bash or an MCP server Friday registers on purpose.

## What is missing

- Evidence is attached to the task, not to a run, stage, or verification attempt, so a rerun cannot be compared with the one before it.
- Nothing starts the product under test from the worktree, on its own port with its own data, and stops it afterwards.
- There is no storyboard: a flow is a sequence of named steps, each with a screenshot and a point in the video, and the UI has no notion of that.
- No browser or emulator tooling is installed, configured, or checked by the doctor.
- A human cannot re-verify a task without re-running the whole workflow.

## Decisions

- **Playwright for web.** It records video natively, takes screenshots per step, and produces a trace.
  Headless Chromium by default.
  A headed browser on a separate desktop is not needed for evidence, because the video is what the human watches.
- **The agent writes a repeatable flow, it does not click by hand.** The verification stage produces a Playwright spec committed under `e2e/friday/<task>.spec.ts`.
  A script can be re-run after a follow-up without an agent, which is what makes cheap re-verification possible.
  Interactive exploration through an MCP browser server comes later, as a way to help write the script, not as the evidence path.
- **Maestro for Android.** Declarative YAML flows, built-in screenshots, and `maestro record` for video.
  Flutter integration tests are the fallback where a project already has them.
  iOS needs a macOS worker and waits for the multi-system phase.
- **Isolation means a fresh app instance, not a fresh desktop.** The product under test runs from the worktree on a free port with scratch data.
  The browser context is fresh per run.
- **Evidence is versioned.** Every verification attempt produces an evidence set tied to the run, the stage, and the check round.
  Sets are never overwritten, so before and after can sit side by side.
- **Verification is a check.** The flow passing is the stage's exit condition, so a failed flow feeds back into the implement stage through the check loop.

## Phase A - Evidence model v2

Foundation.
Ships alone.

### Schema

- `attachments` gains `run_id`, `stage_id`, `round`, and `set_id`.
  Existing evidence rows get null values and still display.
- New table `evidence_sets`: id, task, run, stage, round, status (passed, failed, error), started and finished timestamps, manifest JSON, and a short summary.
- A manifest describes the flow:

```json
{
  "flow": "Profile dropdown opens from the dashboard",
  "target": { "kind": "web", "url": "http://127.0.0.1:4611" },
  "video": "profile-dropdown.webm",
  "steps": [
    { "name": "Open dashboard", "screenshot": "01-dashboard.png", "at": 0.0, "status": "passed" },
    { "name": "Click the profile button", "screenshot": "02-click.png", "at": 2.4, "status": "passed" },
    { "name": "Dropdown shows Settings and Sign out", "screenshot": "03-dropdown.png", "at": 3.1, "status": "failed", "error": "Sign out item not found" }
  ]
}
```

### Runner

- The evidence collector accepts a directory item: `{ "dir": "e2e-evidence/", "manifest": "manifest.json" }`.
  It reads the manifest, saves every referenced file, and records the set.
  Caps rise to 40 files and 100 MB per set, still confined to the worktree.
- Text and single-file evidence keep working exactly as today.

### Web

- The Evidence tab groups evidence by set, newest first, each labelled with its run, stage, round, and status.
- A set renders as a storyboard: the video on top, the steps below as thumbnails with names and pass or fail marks.
  Clicking a step seeks the video to that step's time.
- Text and file evidence outside a set stay in the existing panel.

### Exit criterion

A hand-written manifest and files dropped into a worktree by a test stage appear as a storyboard on the task, and a second set from a later run sits above it without replacing it.

## Phase B - Web verification

### Project settings: verification target

Per project, under a new Verification section:

- Kind: web or Android.
- Web: start command, port variable name, ready URL, and optional seed command.
  For Friday itself: `npm start` with `FRIDAY_PORT`, `FRIDAY_DATA_DIR` pointing at a scratch directory, and ready URL `/api/health`.
- Login: an optional username and password the flow may use, stored with the project's other secrets and redacted from transcripts.

### Runner: app under test

- New service `services/appUnderTest.ts`.
  Before the verification stage it picks a free port, starts the product from the worktree with the configured command and a scratch data directory, waits for the ready URL, and exposes the URL to the agent as `FRIDAY_APP_URL`.
  After the stage it stops the process and deletes the scratch directory.
- Build steps the product needs (for Friday, the web build) run first and their output becomes text evidence when they fail.

### Tooling

- Add Playwright and Chromium as a Friday dependency, installed by the doctor with a clear message when the browser download is missing.
- A tiny helper package `@friday/e2e` exposes `flow(name, steps)`: it wraps Playwright with video on, one screenshot per step, timing per step, and writes the manifest.
  The agent uses the helper rather than raw Playwright so every flow produces the same manifest shape.

### Stage template: Verify in browser

Added to the Feature seed after Test and before Self-review, and to the typed Add stage menu from the workflow revamp.

- Model sonnet, edit permissions, Bash allowed.
- Prompt: write a flow for this task's user-visible behaviour using the helper, run it against `FRIDAY_APP_URL`, fix the flow if the flow itself is wrong, and attach the evidence directory.
  If the product is wrong, report failed with the step and the screenshot so the implement stage can fix it.
- Check: `command: npx friday-e2e run e2e/friday/<task>.spec.ts`, rounds 2, exhausted goes to human.

### Exit criterion

A task on this repository, "the profile button on the dashboard opens a dropdown", runs through Feature and ends with a storyboard showing the dropdown opening, with video, and the flow committed on the branch.

## Phase C - Review and rerun

### Evidence tab actions

- **Re-verify.** Re-runs the committed flow against the current branch without an agent, through the app-under-test service, and produces a new set.
  Cheap, so a human can press it after any follow-up.
- **Request changes.** A text box on the Evidence tab that files a follow-up with the human's note and marks the task to re-verify once the follow-up applies.
  The next set appears on the same tab.
- **Compare.** Pick two sets with the same flow and see steps side by side by name, with a changed marker where the screenshot differs by more than a small threshold.

### Runner

- Follow-ups gain a `reverify` flag.
  When set, the follow-up's success triggers the flow run and the set lands on the task.
- A verification set that fails after a follow-up posts a comment on the task naming the step, so the human sees it without opening the tab.

### Exit criterion

After reviewing the storyboard, a human types "the dropdown should also show my email", the follow-up applies, and a new storyboard appears showing the email, next to the old one.

## Phase D - Android verification

- Project verification kind Android: AVD name, build command, app id, and launch activity.
- Service `services/androidDevice.ts`: boot the AVD headless, wait for the boot-completed property, install the built APK, record with `adb shell screenrecord` in segments, pull the video, and stop the emulator afterwards.
  One emulator per project at a time.
- Maestro flows under `e2e/friday/<task>.yaml`, run by the same helper so the manifest shape is identical.
  Maestro's own screenshots per step map onto storyboard steps.
- Doctor checks: Android SDK, `adb`, `emulator`, an AVD, and `maestro` on the path.
- Stage template: Verify on device.

### Exit criterion

A Flutter task on the Nexus project ends with a storyboard recorded on the emulator, and Re-verify works for it.

## Phase E - Later

- An MCP browser server registered for the verification stage only, so the agent can explore the page before writing the flow.
- Live view: stream a screenshot every second from the running flow into the run strip.
- Trace viewer: keep the Playwright trace and open it from the storyboard.
- Visual regression: pin a set as the baseline and flag drift on later sets.
- iOS simulator through a macOS worker in the multi-system phase.

## Risks

- **Flaky flows.** A flow that fails for timing reasons wastes a check round and sends a false failure to the implement stage.
  The helper waits on the ready URL and on element visibility, and the check allows two rounds.
- **Video size.** A three-minute WebM at 720p is around 10 MB, within the per-file cap, but sets are capped at 100 MB.
- **Ports and scratch data.** Two verification runs on the same project need separate ports and directories, which the service allocates per run.
- **Secrets in screenshots.** Login screens can show credentials.
  The helper masks password fields, and the prompt tells the agent never to screenshot settings pages that show tokens.
- **Emulator boot time.** Two to three minutes on a cold start.
  Keep the emulator warm between runs on the same project.

## Board tickets

Keep each description short and let Generate with AI expand it.

| Order | Ticket | Phase | Workflow |
| --- | --- | --- | --- |
| 1 | Evidence sets: schema, manifest, directory collection | A | Feature |
| 2 | Storyboard view on the Evidence tab | A | Feature |
| 3 | Project verification settings for web targets | B | Feature |
| 4 | App-under-test service: start, ready, stop from a worktree | B | Feature |
| 5 | Playwright dependency, doctor check, and the flow helper | B | Feature |
| 6 | Verify in browser stage template and Feature seed update | B | Feature |
| 7 | Re-verify and Request changes on the Evidence tab | C | Feature |
| 8 | Compare two evidence sets | C | Feature |
| 9 | Android device service and Maestro flows | D | Feature |
| 10 | Verify on device stage template and doctor checks | D | Feature |
