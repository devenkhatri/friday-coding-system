<!-- friday-map covers=packages/server/src/services/autopilot.ts,packages/server/src/services/autopilotBreaker.ts,packages/server/src/services/autopilotReopen.ts,packages/server/src/services/autoMerge.ts,packages/server/src/services/autoMergePrompt.ts,packages/server/src/services/feature.ts,packages/server/src/services/featureShipped.ts,packages/server/src/services/handoffs.ts,packages/server/src/services/media.ts,packages/server/src/services/media/,packages/server/bin/friday-media.mjs synced=2c211571088d16c1ce05eaf57ab1966a61194ac9 -->
# Server: autopilot, features and media

Two unrelated clusters that both hang off the runner: Autopilot (hands-off task driving, auto-merge, the feature page; docs/autopilot-plan.md) and the media seam a Video run's stages generate files through (docs/video-plan.md, Sub-project 4).

## Autopilot

- `autopilot.ts` - `isDriving(task)` is the one answer to "is Autopilot driving this task": the task's `autopilot_mode`, else its umbrella's, else the project's switch; a paused project drives nothing, and a video task is never driven. `resolveDriving()` is the pure rule.
- `autopilotBreaker.ts` - the circuit breaker and the budgets: `noteOutcome()` counts success/failed/parked and the third distinct task in a row pauses the project (`pauseProject()`, `projects.autopilot_paused_reason`, cleared only by a person); `noteMergeFailed()` pauses at once; `featureSpend()`/`budgetHit()` cap a feature's agent turns and wall-clock; `autoStartHold()`/`autoStartHolds()` keep the scheduler from starting a capped feature's children.
- `autopilotReopen.ts` - `reopenable()`/`reopenDecision()`: a person takes back a counter-agent decision, which reruns the stage from there and stamps `reopened_at` so the second question is the person's.
- `autoMerge.ts` - `onReview()` (called from `runner/finalize.ts`): with `auto_merge` on, mechanical conditions first (no agent), then a `counter_merge` verdict, then `bulkMerge.mergeTaskNow`. Every decision is a `decisions` row of kind `merge`, written pending first so `recoverPendingMerges()` finds it after a restart; a park leaves the task in Review.
- `autoMergePrompt.ts` - the merge prompt and `parseMergeVerdict()`; anything but a clear "merge" reads as a park.
- `feature.ts` - `featureDetail()`: an umbrella task's page (children in dependency order via Kahn's algorithm, decisions, spend against the caps); `toDecision()`.
- `featureShipped.ts` - `noteTaskDone()`: the once-per-feature summary and notification, claimed through `tasks.shipped_at` with a conditional UPDATE.
- `handoffs.ts` - when a child concludes, a summary is appended under `## Handoffs` in the umbrella's plan document; later children are staged a copy folded to `STAGING_BUDGET`.

## Media

- `media.ts` - the barrel; its header lists the modules. Callers import from here.
- `media/types.ts` - the `MediaDriver` contract and `MediaError` (its `code` is what the shim prints).
- `media/registry.ts` - every provider's models and per-unit prices keyed on model and resolution; vendor rows are exported by each driver, which never imports the registry.
- `media/settings.ts` / `videoSettings.ts` / `providers.ts` - the project's `video` settings and provider resolution, key scrubbing, and the Settings side (set up or not, the Test button); no function returns a key.
- `media/token.ts` - the run token the shim authenticates with; `paths.ts` keeps every read and write inside the run's worktree, checked on the real path too.
- `media/cache.ts` - content-addressed cache scoped to the project; a hit is a free job of its own.
- `media/budget.ts` / `spend.ts` - what a run has committed (finished at cost, in-flight at estimate) against `budget_usd`, checked before any vendor is asked.
- `media/store.ts` / `jobs.ts` / `generate.ts` - the `media_jobs` rows, driving a job and polling a vendor with backoff (15 minute cap, `resumeJobs()` at boot), and one call end to end as `routes/media.ts` makes it.
- `media/drivers/` - one module per provider: `fake` (with `fakeMp4.ts`), `openai`, `google`, `kling`, `runway`, `elevenlabs`, and `local` (ComfyUI and speech, under `drivers/local/`); `index.ts` has `driverFor()`. `drivers/fixtures/` holds the recorded vendor responses the driver tests replay.
- `packages/server/bin/friday-media.mjs` - the dependency-free `friday-media clip|still|voice|music` shim a stage runs; it holds no provider key and sends the request with the run token.

## How it fits

`runner/finalize.ts` and `runner/lifecycle.ts` feed Autopilot's outcomes; `services/tasks.ts` and the scheduler read `isDriving` and `autoStartHold`.
Media is reached over `routes/media.ts` by the run token, never a user session; the Video workflow is `seed-workflows/video.yaml` (`server-tasks-workflows.md`).

## Rules

- Nothing else reads `tasks.autopilot_mode`, `projects.autopilot` or the pause reason to answer "is Autopilot on" - call `isDriving`.
- An unclear merge answer parks; a park never merges.
- Media files are only written inside the run's worktree, and a cache hit or a failure is never charged.
