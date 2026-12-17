# Verification discovery

Status: design approved 2026-09-17; built 2026-09-30 in waves 1 to 3, verified end to end on a sandbox (discovery, sign-in from the repo's seed, saved recipe reused on the next run).

## Goal

Remove the per-project Verification form.
Friday works out by itself how to start a project's product, how to keep it off real data, and how to sign in.
A person is asked only when Friday is genuinely stuck, and whatever they answer is saved so it is asked once per project, not once per run.

## Decisions already made

- A built-in discovery agent proposes the recipe; the server keeps starting the product.
  Isolation (scratch port and data), the app slot, restart between check rounds, and agent-free Re-verify all stay as they are.
- The recipe and credentials live in the existing `projects.verification` column, in the existing `VerificationSettings` shape.
  They never go into `verification.md`, because memory notes are injected into prompts and travel with memory exports.
- There is no settings surface of any kind, not even a read-only one.
  A wrong or outdated recipe is corrected in the run.
- The per-project "Skip this stage for this project" opt-out goes away.
  A project with nothing to drive resolves to kind `other` by itself, and one run's stage can still be skipped from the task chat.

## What is removed

Web:

- `packages/web/src/pages/projectSettings/VerificationTab.tsx`.
- Its entry in `projectSettings/tabs.ts` and `projectSettings/ProjectSettings.tsx`.
- The Verification cases in `pages/ProjectSettings.test.tsx`.
- The Workflow editor hint near `WorkflowEditor.tsx:1034` is reworded: Friday works out how to start the product, there are no settings to point at.

Server:

- `services/verificationNotes.ts` and `verificationNotes.test.ts`, apart from the read-back used once by the adoption step below.
- The `verification:<field>` question kind: `answerVerification` in `runner/answers.ts`, and the `ask` and `none` branches of `startStageApp` in `runner/stage.ts`.
- The "Change how the product starts" failure option and `clearVerificationFields`.
- `verification` from the project PATCH schema in `routes/projects.ts`, and the PATCH cases in `routes/projects.test.ts`.
- `verification` from the project GET payload and from the project type in `packages/shared/src/api.ts`, since the tab was its only reader.
  The `VerificationSettings` type itself stays where the server needs it.
- The autopilot comment in `runner/autopilot.ts` that mentions the verification setup question is updated.

Kept unchanged:

- The `projects.verification` column, `db/rows.ts`, and the test fixture's `verification` option.
- `services/verification.ts` (types and `normalizeVerification`).
- `appUnderTest.ts`, `androidDevice.ts`, `desktopApp.ts`, `appSlot.ts`.
- Project export and import, which already carry the column.

## Adopting what projects already answered

No schema change is needed, so there is no `MIGRATIONS` entry.
A boot-time, idempotent step `verificationDiscovery.adoptRecordedNotes()` runs next to `learning.backfillCategories()` in `index.ts`.
For every project whose `verification` column is null, it reads the old field bullets from the project tier's `verification.md`.
A complete recipe (web or desktop with a start command, Android with AVD and app id, or `other`) is validated through `normalizeVerification` and written to the column.
A recorded `none` (the old opt-out) is written as `{ kind: 'other' }`.
An incomplete or invalid note is ignored; discovery handles that project on its next run.
The note file itself is left alone; it is ordinary memory content from now on.
The small bullet reader moves into `verificationDiscovery.ts` as a private helper so `verificationNotes.ts` can be deleted.

## Discovery

New file `packages/server/src/services/verificationDiscovery.ts`.

`ensureRecipe(projectId, worktree, opts)` is the one entry point:

1. Return the saved recipe when the column holds one.
2. Otherwise run discovery, test-start the result, save what worked, and return it.
3. When discovery cannot produce a recipe that starts, return a `stuck` result carrying the last failure output, and let the caller ask a person.

Concurrent calls for the same project share one in-flight promise, so two runs never discover the same project twice.

The agent:

- A new built-in agent key `verification_discovery` in `services/builtinAgents.ts` and `BuiltinAgentKey` in shared, default `sonnet` with effort `medium`.
  It appears in Settings, Built-in agents, like every other one.
- Run through the existing Claude driver with read-only tools (Read, Glob, Grep) and the worktree as its working directory.
- The prompt tells it what to read: package manifests and their scripts, README and docs, `.env.example` and other env samples, docker-compose files, seed, fixture and migration files, existing e2e or Playwright tests, Android and Electron markers (`AndroidManifest.xml`, `build.gradle`, `pubspec.yaml`, `electron` in dependencies), and the code map under `docs/map/` when present.
- It must find how the product is pointed at a scratch data directory or database, and express that in `env` with `{port}` and `{scratch}`, so a verification run never touches real data.
- It answers with one JSON object in the `VerificationSettings` shape plus a short `why` string: `kind`, `build`, `start`, `ready`, `env`, `login`, and for Android `avd`, `apk`, `appId`.
  A desktop start command must carry `{cdpPort}`.
  For Android, the AVD is picked from the emulators actually installed on the machine (`androidDevice` already lists them); the list is given to the agent in the prompt.
- A CLI, a library, or a service somebody else hosts is answered as `{ kind: 'other' }`.

The loop:

- The answer is validated with `normalizeVerification`.
- A valid recipe is test-started with `appUnderTest.start`, under the project's app slot.
- A validation error or a start failure goes back to the same agent session with the error and the captured start output, for up to 3 rounds in total.
- Each round is a run note ("Working out how to start this product", "That did not start; trying again with the output"), and a failed start's output is attached as evidence the same way a product start failure is today.
- Only a recipe that actually started is saved.
  In a stage, the instance that started is kept and handed to the stage, so the product is not booted twice.
- A hint from a person (see Correction) is included in the prompt when there is one.

## Credentials

Discovery looks for credentials in seed scripts, fixtures, env samples, README "default login" sections and test helpers, and checks whether a sign-up flow lets an agent make its own account in the scratch instance.
What it finds goes into `login` with the recipe and reaches the stage as `FRIDAY_APP_USER` and `FRIDAY_APP_PASSWORD`, exactly as now.

When discovery finds none, nothing is asked up front; many products have no login at all.
`appVerifyBlock()` in `runner/prompts.ts` gains a short section:

- If the product wants a sign-in and `FRIDAY_APP_USER` is not set, or the given credentials are refused, look in the repository first, then try signing up in the scratch instance, and only then ask with `FRIDAY_QUESTION`.
- When you signed in with credentials that did not come from the environment, report them in the stage result as `"login":{"user":"...","password":"..."}`.
- Pass the password to `friday-e2e` as `FRIDAY_APP_PASSWORD` so it is masked in every still.

On a stage that ends `done` and reports `login`, `finishStage` writes it into the saved recipe through `verificationDiscovery.saveLogin()`.
That covers both cases with one mechanism: credentials the agent found by itself, and credentials a person typed as an answer.
The next run gets them from the environment and asks nothing.
The `login` value is stripped from the stage result before it is stored or shown, and the password is never written to a run note, a memory note, or a lesson.

## Correction

- A saved recipe that fails to start triggers one automatic rediscovery, with the failure output as input and a run note saying so.
- When that also fails, or first-time discovery ends `stuck`, the stage parks on a `failure` question with the options `Retry stage`, `Tell Friday what changed`, and `Abort run`.
  `Tell Friday what changed` carries free text.
  The answer clears the saved recipe, stores the text on the stage's own state as `discovery_hint`, and resumes the stage, which runs discovery again with the hint.
- On an Autopilot task the counter agent answers this question like any other failure question.
- A restart between check rounds (`restartProduct`) keeps its current behaviour: a product that no longer starts from the worker's changes is that round's finding, not a reason to rediscover.

## Re-verify and Generate evidence

`reverify.requireVerificationSettings()` becomes async and calls `ensureRecipe` with the task's worktree instead of refusing.
The two 400 messages that point at Project settings, Verification are removed.
Discovery there reports through the same task comments Re-verify already uses.
A `stuck` result becomes a comment that says what failed and that the next run will ask.

## Code shape

- `verificationDiscovery.ts` holds `ensureRecipe`, `rediscover`, `saveLogin`, `adoptRecordedNotes`, and the prompt; it is a service and imports nothing from `routes/`.
- `startStageApp` in `runner/stage.ts` shrinks: resolve through `ensureRecipe`, start (or adopt the already started instance), hand over the env.
  `stage.ts` is already far past 400 lines, so the app-start functions (`startStageApp`, `restartProduct`, `waitForAppSlot`, `releaseAppSlot`) move to a new `runner/stageApp.ts` as part of this work.
- `StageCtx.appSettingsFromNotes` is deleted.

## Tests

Server, using `mockClaude` and the shared fixtures:

- Discovery: a valid answer is saved; an invalid answer and a failed start are retried with the output; three failures end `stuck` and save nothing; `other` is saved without starting anything; concurrent calls share one run.
- Stage: no recipe leads to discovery and then a started product with no question asked; a saved recipe that fails triggers one rediscovery; `Tell Friday what changed` clears the recipe and passes the hint.
- Credentials: a `done` result with `login` updates the column and the stored result no longer contains it; the next run's env carries the login.
- Adoption: complete notes are copied, `none` becomes `other`, invalid notes are ignored, a second boot changes nothing.
- Re-verify and Generate evidence run discovery instead of returning 400.
- Routes: PATCH with `verification` is rejected by the schema and GET no longer returns it.
- `runner.app.test.ts`, `reverify.test.ts`, `generateEvidence.test.ts`, and `stage.appSlot.test.ts` are updated; `verificationNotes.test.ts` is deleted.

Web: the Verification cases leave `ProjectSettings.test.tsx`, and a case asserts the tab is not listed.

End to end, on a sandbox instance on port 4620 with a copy of the data (never the live instance on 4520, and no run staged as `running`):

- Project settings shows no Verification tab, and the remaining tabs lay out cleanly.
- A project with an empty `verification` column runs a Verify stage: discovery notes appear, the product starts, the flow signs in, evidence is recorded, and the column now holds the recipe.
- A second run starts straight from the saved recipe.

## Waves

1. Server core: `verificationDiscovery.ts`, the built-in agent key, adoption at boot, and their tests.
2. Runner: `runner/stageApp.ts`, the new `startStageApp`, correction and `login` saving, prompt changes, removal of `verificationNotes.ts` and the question kind, and test updates.
3. Re-verify and Generate evidence, the routes and shared types, then the web removal.
4. The four checks (`typecheck`, `lint`, `format:check`, `test`), the sandbox end-to-end pass, and the code map refresh.

Waves 1 to 3 go to sonnet agents, one per wave, in order, since each builds on the last.
The session model reviews each wave's diff and runs wave 4.
