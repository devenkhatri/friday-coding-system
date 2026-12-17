# Friday video plan: brand-faithful videos from a brief, edited by conversation

An ordered plan, agreed with Jwal on 2026-09-16 and refreshed on 2026-09-30 against `main` at ffbe763, for making videos in Friday.
A person uploads a project's brand kit once, describes the video they want, approves a storyboard, and gets a rendered cut on the ticket.
They change it by saying what to change, and every cut is kept.
The same pipeline covers a video cut from uploaded footage, a video built from generated clips, and anything between.

It ships as four sub-projects, each a stacked chain of pull requests, each green on its own, and each with an exit criterion.
The final exit criterion is Friday's own launch video, produced end to end on this machine.
The work happens on branches named `friday/video-<n>-<slug>` in the worktree `C:\Users\Jwal\Desktop\Friday-video`.

## Decisions

Made in the conversation that produced this plan.
Do not re-litigate them.

- **One pipeline, three styles.**
  A Remotion composition is always the container.
  Each scene's visual comes from wherever the storyboard says: a kit file, a recorded product flow, a generated clip, or the composition alone.
  A fully generated video is a storyboard where every scene is generated, not a separate mode.
- **Remotion, under its free licence.**
  Remotion 4.0.525 is free for individuals and for-profit organisations of up to three employees, which is the case here.
  If the headcount crosses that line a company licence becomes a line item; nothing in the design changes.
- **The brand kit is a document kind, per project.**
  Docs already give a project uploaded files, in-place editing of text, slugs that survive export, and staging into a run.
  The kit is a third kind beside reference and plan, with a part per file and one notes document for colours, type, tone and motion.
  No separate palette editor.
- **A hidden video repository per project.**
  Friday scaffolds it, registers it with the repository role `video`, and never offers it as a choice.
  It holds code only; kit files and renders are never committed.
  No pull request is opened for a video task.
- **Two stages.**
  Storyboard, on the think rung, behind a human gate, keeping the stage id `plan` so the Plan tab and its gate work unchanged.
  Produce, on the build rung, behind a human gate, with a check loop.
  The gate on Produce is the review.
- **The entry point is a Videos tab, not the board.**
  A project gets a Videos tab with one large prompt box and a Generate button; pressing it creates and starts a task on the Video workflow in one step, with the brand kit attached automatically.
  Video tasks are hidden from the Kanban board columns; the Videos tab is their home, and the dashboard's Waiting-on-you strip still surfaces one that needs a person.
  A missing kit is a banner on the tab pointing at Docs, never a block.
- **Edits are conversational.**
  Before approval, Change something at the gate sends Produce back.
  After approval, the box files a follow-up that re-renders.
  Both produce a new cut.
  No per-scene controls and no timeline editor.
- **Keys stay on the server.**
  Vendor keys are instance settings, masked in the API.
  An agent reaches a provider only through a shim that calls the local Friday server with a per-run token.
  No key ever enters a worktree or a prompt.
- **Providers.**
  Google (Veo, image, speech, Lyria), ElevenLabs (speech, sound effects, music), Runway and Kling (clips), OpenAI (stills and speech only), and Local (a ComfyUI and an OpenAI-compatible speech endpoint on this machine).
  Sora is excluded: OpenAI removed the Videos API and every sora-2 model on 2026-09-24, and they now return 410 Gone; no OpenAI video model remains.
  Google's Veo and Lyria have no free tier (some Google image and speech models have limited free access, so the statement holds only for Veo and Lyria); the free path is Local, on this machine's 16 GB card.
  Provider facts were verified by web research on 2026-09-30; anything marked "to confirm in the driver step" is unverified and is settled by that provider's driver step.
- **Cost is a first-class row.**
  Every generation is a media job with its provider, model, parameters, and cost.
  A per-run budget is enforced by the server, the storyboard shows an estimate before approval, and identical requests are served from cache.
- **The first video is Friday's own launch video**, from the kit in `docs/brand`, two real recorded flows, a generated voiceover, and music.
- **This document is the spec**, in `docs/` beside the other programme plans, not under a skill's default folder.

## Where the code stands today

### Files and documents

`services/attachments.ts` stores content-addressed blobs under `data/attachments/<two>/<sha>` with one row per owner, an allow-list of eleven media types (images, PDF, text, JSON, CSV, MP4, WebM), and a 25 MB cap the raw-body route in `routes/attachments.ts` enforces in memory.
Agents never receive bytes: `attachments.stage()` copies files into `.friday/attachments/` in the working directory and names them in a prompt section.

`services/docs.ts` (about 401 lines, at the size limit) keeps a project's documents as a row (slug, title, description, kind) plus one attachment row owned by `('doc', id)`.
`DOC_KINDS` in `@friday/shared` is `['reference', 'plan']`; migration `0047-docs-kind` added the column with no CHECK constraint, `docs.asDocKind()` reads any unknown kind as `reference` on read, create, and update, and `routes/docs.ts` accepts `kind` loosely.
`docs.create()` checks `attachments.MAX_BYTES` and `attachments.isAllowed()` before the row exists, and its error message lists the allowed types.
`docs.resolve()` finds `@doc:<slug>` references in any text, `docs.stage()` copies the files under `.friday/docs/`, and `runner/prompts.ts` does both for every stage, from the task text, comments, updates, and the stage's own prompt.
Text documents are editable in place; everything else is replaced whole.
The Docs tab (`pages/docs/`) has a Reference section and a Plans section, a kind picker on upload, and a pane that renders images and video.
`DocList.tsx` splits documents by `kind !== 'plan'` and `kind === 'plan'`, and `UploadForm.tsx` labels only plan versus reference.
Multi-file upload exists, as `uploadDoc(projectId, file, { kind })` in `pages/docs/helpers.tsx`.
Project export and import carry documents by slug (`services/portability/projectExport.ts` and `projectImport.ts`, whose `docs.create()` call passes `kind`).

### Repositories and starting a task

`repos.role` is one of `REPO_ROLES` (`backend`, `web`, `mobile`, `library`, `infra`, `other`) and `repos.is_reference` marks a repository that lives outside the project folder and is never cloned.
About eight places count "the project's product repositories" by filtering on `is_reference`: `tasks.nonReferenceRepoCount()` (its callers are `runner/lifecycle.ts` and `workflow-schema.ts`'s `resolveWorkflowScopes()`), `startTask.resolveStartRepos()`, `runner/workspace.ts` (`repoCountFor()` and three further `is_reference` branches), `runner/leadBoard.ts`, `codeMap/status.ts`, and three SQL sites in `codeMap/sync.ts`.
`startTask.startPreconditions()` refuses a project with no repository at all, and passes as soon as a video repository exists.
`services/demo.ts` already scaffolds a real git repository inside the project folder and registers it, which is the pattern the video repository follows.
`gitops.ensureWorktree()` opens one worktree per run; worktrees hold no `node_modules`.

### Workflows and stages

Builtin workflows are the YAML files in `packages/server/seed-workflows/`, enumerated by `workflowSeeds.ts` and seeded into every project; there are four today (Feature, Fix, Quick, Investigate), so Video is the fifth.
`stagePresets.ts` offers `plan`, `implement`, `verify`, `investigate` for `extends:`.
`WorkflowDef` has `finalize.pr: 'auto' | 'skip'` and `finalize.sync`, so a read-only workflow that never opens a pull request already exists as a shape.
A stage with `app: true` gets the product started per the project's verification settings and `FRIDAY_APP_URL` in its environment, which `runner/stage.ts` builds into `ctx.stageEnv` (the shim PATH entry and `FRIDAY_LIVE_DIR` are added in the same place); a project with verification off gets "nothing to start" as a real, non-failing answer.
`stage.ts` treats stage id `plan` specially: it parses plan questions and the Plan tab renders that stage's versions with an overview block, Approve, and Change something.
The overview's Effort line is applied when the plan is approved, in `runner/answers.ts` through `applyPlanEffort()` in `runner/planEffort.ts`, which uses `update()` on the task; it is not read in `stage.ts`.
`runner/stage.ts` is 1,200 lines and unsplit, against the 400-line rule, so no step below edits it beyond a one-line call without first splitting the part it needs into a sibling file.
A separate branch, `friday/verification-discovery`, is moving the app-start functions out of `stage.ts` into `runner/stageApp.ts`; a step that must touch that area rebases onto it first.

### Evidence, follow-ups, and tools

A stage's result marker carries an `evidence` array; `runner/evidence.ts` hands each item to `evidence.collectSet()`, which reads a manifest from a directory inside the worktree.
The manifest shape is what `packages/e2e` writes: `flow`, `video` (a file in the directory), `status`, `summary`, and `steps[]` of `{ name, screenshot, at, status, error }`.
The set gets `video_attachment_id` and one attachment per step, and `components/Storyboard.tsx` renders it as a strip of stills against a recording.
`evidenceCompare.ts` pairs two sets' steps by name and flags a still that changed.
Sets are never overwritten.

A follow-up (`runner/followups.ts`) is a real one-stage run, `revise`, in the task's existing worktree and branch, driven by `lifecycle.execute()`, so it can carry evidence in its result marker like any stage.
It inherits the prior run's `finalize.pr`.
`taskChat.composerState()` turns the box into "change" once a task is idle and says, through `reverify`, whether flows will be re-recorded; since PR #179 that re-record replays only the flows changed on the task's branch (`friday-e2e run --changed`), not every recorded flow.
`ComposerState` also carries `can_ask`.
`followUpWorkflow(stagePrompt, maxTurns, pr)` in `runner/followups.ts` builds the one-stage revise workflow.

`services/toolShims.ts` writes `data/bin/friday-e2e` (and `.cmd`) and puts that directory first on a stage's PATH, so a stage calls a Friday-owned tool without Friday's `node_modules/.bin` leaking onto its PATH.
A stage receives `FRIDAY_APP_*` variables when the product is started for it, and nothing else Friday-specific.
`collectSet()` skips any file larger than `attachments.MAX_BYTES` (25 MB) and stops at `MAX_SET_BYTES` (100 MB), `MAX_SET_FILES` (40), and `MAX_STEPS` (60), so a 1080p MP4 over 25 MB would be dropped silently.

### Settings, built-in agents, and health

Instance settings live in the `settings` table; `routes/system.ts` lists the readable keys in `SETTING_KEYS` and masks `anthropic_api_key` and the two OAuth secrets through `MASKED_KEYS`.
`builtinAgents.ts`'s `runAs(key)` is the one way a housekeeping call picks a model; `BuiltinAgentKey` has 18 keys today, ending in `counter_gate`.
The Health page (`services/setup/`) has a catalogue of installable steps in `setup/steps.ts` (`install-browser` is the pattern) with a one-at-a-time job runner, typed by `SetupStepId` in `@friday/shared` and rendered by `pages/settings/health/StepPanel.tsx`.
Migrations run to `0054-interventions-stage`; ids are not contiguous, and the new ones below take full ids in landing order.
Re-check the highest id at branch time and take the next free numbers.

### What is missing

No media types for fonts, SVG, audio, or MOV, no upload larger than 25 MB, and no way for a rendered MP4 over 25 MB to become evidence.
No document kind for a brand kit and no way to say what a file is for.
No repository role a task can run on without it counting as a product repository.
No workflow that renders anything, no Remotion, no headless browser on the Health page.
No way for an agent to reach a generation vendor, and no place for those keys.
No cost row for anything but Claude.

## The flow we want

The walkthrough for the launch video that prompted the plan.

1. **Kit.**
   In the Friday project's Docs tab, the person presses Start brand kit.
   Friday creates the notes document from its template; they paste the colour tokens, the font names and the tone lines from `docs/brand/friday-brand.html`, and upload the logo mark, the app icon, the tray icon, and the two font files, each with its part.
2. **Ask.**
   They open the project's Videos tab and type into its prompt box: "A 60-second launch video for Friday: the board, a task running by itself, and the review, with a calm voiceover and our colours."
   They pick 16:9 from the format chips and press Generate.
   Friday creates a task on the Video workflow, starts it, and opens it, so they watch the storyboard being written.
3. **Storyboard.**
   The Storyboard stage reads the ask and the whole kit and writes the storyboard: an overview block with headline, length, format, voice, scene count, and the estimated provider cost, then seven scenes with duration, visual and its source, on-screen text, script line, and music cue.
   Had they left the format chips alone, it would have asked one question first.
   Two scenes name real flows to record: "Open the board and start a task" and "Approve the plan and watch the run".
   The gate opens; the Plan tab, labelled Storyboard, shows the overview.
4. **Approve.**
   The person strikes one scene, presses Change something, and approves the second version.
5. **Produce.**
   Friday starts a scratch Friday for the stage, and the stage records the two flows with `friday-e2e`, generates the voiceover per script line and a music bed with `friday-media`, copies the logo and fonts into the public folder, writes the composition and the theme, renders a smoke cut for the check, then the full 1080p cut, and ends with an evidence item pointing at the out folder.
   The judge compares each scene's still to the storyboard.
6. **Review.**
   The Produce chat ends with the player and the scene strip, then the gate card.
   The person says "the intro is too long, cut it to three seconds" in Change something; Produce re-renders as a new attempt and a second cut appears.
   They approve; the task is done, the cut is the deliverable, and the composition is committed on the task branch.
7. **Edit later.**
   A week on, they type "swap the music for something brighter" in the box.
   A follow-up re-renders, a third cut appears, and Compare shows only the audio changed.

A project that only ever cuts uploaded footage runs the same way with no provider connected.
A brief that wants every scene generated runs the same way with every scene's source set to a provider.

## Sub-project 1: the brand kit in Docs

### Data

`DOC_KINDS` becomes `['reference', 'plan', 'brand']`; no kind migration is needed, because the column has no CHECK constraint and `asDocKind()` already tolerates unknown values.
A new option list, `BRAND_PARTS`, is `['notes', 'logo', 'wordmark', 'font', 'guideline', 'footage', 'still', 'voice', 'music', 'other']`, with `BrandPart` derived from it.
Migration `0055-docs-part` adds `docs.part TEXT` (nullable), and `db/rows.ts` gains the column.
`Doc` gains `part: BrandPart | null`; it is null on reference and plan documents and never null on a brand document.
A project has at most one document with part `notes`; `docs.createBrandNotes(projectId, userId)` creates it from `BRAND_NOTES_TEMPLATE` and returns the existing one when it is there.

The template's sections: Colours (one `name: #hex` per line, with a note that the first is the primary), Typography (display and body, each a font name matched to an uploaded font part), Voice and tone, Taglines, Logo usage, Motion (pace, transitions, what never moves), Do and don't.

### Files and uploads

`docs.create()` enforces `attachments.MAX_BYTES` and `isAllowed()` before the row exists; for a brand document it applies `MAX_MEDIA_BYTES` to audio and video, and its error message is updated to list the new allowed types.
`services/docs.ts` is at the size limit, so the brand-kit functions below live in a new `services/docsBrand.ts`, re-exported from `docs.ts` by one line.
The allow-list gains `image/svg+xml` (.svg), `font/ttf` (.ttf), `font/otf` (.otf), `font/woff2` (.woff2), `audio/mpeg` (.mp3), `audio/wav` (.wav), `audio/mp4` (.m4a), and `video/quicktime` (.mov).
Two caps: `MAX_BYTES` stays 25 MB for documents and images, and `MAX_MEDIA_BYTES` is 500 MB for audio and video.
The upload route keeps the in-memory raw parser for the small cap and, for an audio or video content type, streams the body to `data/attachments/tmp/<random>` while hashing it, then calls `attachments.saveFile()` with the temp path and the hash, which moves the file into place or drops it when the blob exists.
A failed or aborted stream deletes the temp file and writes no row.
The download route sends `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff` for `image/svg+xml`, so opening an SVG's URL directly can run no script; the document pane shows it through an `img` element.

### Staging into runs

`docs.brandKit(projectId)` returns the brand documents ordered by part then title.
`docs.stageBrandKit(projectId, dir)` copies each file to `<dir>/<part>/<filename>` and returns one line per file naming its part, its path, and its description.
`docs.brandPromptSection(lines, notesText)` builds the "Brand kit" prompt section with the notes inlined in full and the file lines under it.
Sub-project 2 calls these for a video stage; in this sub-project they exist with tests and a brand document reaches an agent only through an `@doc:` reference, as any reference does.

### The Docs tab

`DocList.tsx` gains a third section, Brand kit, grouped by part, with a Start brand kit button when the project has no brand document; its `kind !== 'plan'` reference filter changes to `kind === 'reference'`, so brand documents leave the Reference section.
`UploadForm.tsx`'s kind picker (which labels only plan versus reference today) gains Brand and, when Brand is chosen, a part select built from `BRAND_PARTS`.
`uploadDoc(projectId, file, { kind })` in `helpers.tsx` gains `part` in its meta, and the multi-file upload in `Docs.tsx` passes it.
`DocPane.tsx` gains three renderers: an SVG as an image, an audio file with a native player, and a font as a sample line rendered in that face through an `@font-face` rule pointing at the file URL.
Editing a document's part happens in the same inline field as its description.

### Portability

The bundle's document shape gains `part`, written by `projectExport.ts` and read by `projectImport.ts` into its `docs.create()` call; import coerces an unknown part to `other` and a part on a non-brand kind to null.

### Contract

- `@friday/shared`: `DOC_KINDS`, `BRAND_PARTS`, `BrandPart`, `Doc.part`.
- `POST /projects/:id/docs` accepts `part` when `kind` is `brand` and rejects it otherwise; `PUT /docs/:id` accepts `part` under the same rule.
- `POST /projects/:id/docs/brand-notes` creates or returns the notes document.
- `GET /attachments/:id/download` sets the SVG headers.
- Migration `0055-docs-part`.

### Exit criterion

On a sandbox copy of the live database, the Friday project's kit is uploaded from `docs/brand` with parts, the notes document holds the tokens, the pane shows the fonts and the SVGs, and a Quick task whose description says `@doc:brand-notes` reads it.

## Sub-project 2: the video repository and the Video workflow

### The repository

`REPO_ROLES` gains `video`.
`services/repos.ts` exports `isProductRepo(repo)` (`!is_reference && role !== 'video'`) and `PRODUCT_REPO_WHERE`, the SQL fragment the counting sites switch to, and `nonReferenceRepoCount()` is renamed `productRepoCount()`, with its callers in `runner/lifecycle.ts` and `workflow-schema.ts` following.
The sites are `tasks.ts`, `startTask.ts`, `runner/workspace.ts` (all four branches), `runner/leadBoard.ts`, `codeMap/status.ts`, and the three queries in `codeMap/sync.ts`; the video repository is excluded from each, so the code map never indexes it.
The Repositories settings tab lists the video repository as one read-only "Video workspace" row with its path and no role or consumes controls.

`services/videoRepo.ts` exports `ensureVideoRepo(projectId)`.
When the project has no repository with role `video`, it creates `<project folder>/video`, runs `git init -b main`, writes the template, commits "Scaffold video workspace", runs `npm install`, and inserts the repository row with `name: 'Video workspace'`, `source: 'local'`, `has_remote: 0`, `role: 'video'`, `role_source: 'set'`.
The template lives in `packages/server/video-template/` and is copied, not generated:

- `package.json` pinning `remotion`, `@remotion/cli`, `react`, `react-dom`, and `typescript`, plus whichever Remotion media packages step 5 finds the current version needs for video and audio tags, with scripts `render`, `smoke`, and `check` (`tsc --noEmit` then `smoke`).
- `src/index.ts` registering the root, `src/Root.tsx` declaring one composition, `Main`, with a `format` prop of `16:9`, `9:16`, or `1:1` and the storyboard as its input.
- `src/theme.ts`, regenerated at every run start from the notes document by `videoRepo.themeFromNotes()`, which lifts `name: #hex` lines and font names and falls back to a neutral palette when a section is missing.
- `src/storyboard.ts`, the scene type: id, title, duration in seconds, source (`kit`, `recording`, `generated`, `composition`), file, on-screen text, script line, music cue.
- `src/scenes/` with four starting scene components (Title, Caption, Clip, LogoOutro) and `src/scenes/index.ts` mapping scene kinds to components.
- `scripts/render.mjs`, which renders `out/video.mp4`, one still per scene at its start second into `out/scene-NN.png`, and `out/manifest.json` in the recorder's shape with `flow` set to the cut title, `video: 'video.mp4'`, and one step per scene (`name: 'NN Title'`, `screenshot`, `at`, `status: 'passed'`); `--smoke` renders twelve frames at quarter scale and no stills.
- `.gitignore` with `node_modules/`, `out/`, `public/brand/`, `public/gen/`, and `.friday/`.

When `lifecycle.ts` opens a worktree for a repository with role `video` it creates a junction from `<worktree>/node_modules` to the repository's own `node_modules` and calls `videoRepo.stageKitInto(worktree)`, which stages the kit with `docs.stageBrandKit()` into `<worktree>/public/brand/` and writes the theme with `themeFromNotes()`.
The worktree guard is unchanged: the render runs as a child process and writes only under the worktree, and the junction's target is written by nothing but `npm install`.

A Health page step, `video_render` in `SetupStepId`, installs the template's dependencies in every project's video workspace that has one and runs the Remotion browser download, so the first render does not stall.
`ensureVideoRepo()` does the same inline when the step never ran, slower.

### The workflow

`WorkflowDef` gains `target?: 'code' | 'video'`; absent means code.
The zod shape in `workflow-schema.ts` accepts it, the YAML round-trips it, and the editor shows it as a read-only line on a builtin.
`startTask.resolveStartRepos()` returns `[ensureVideoRepo(projectId).id]` when the workflow's definition targets video, before any other rule, and `startPreconditions()` allows a project with no repository when the workflow targets video (once the video repository exists it passes on its own, since it counts any repository).
The scheduler goes through the same functions.

`seed-workflows/video.yaml`, the fifth builtin:

```yaml
name: Video
description: >
  Storyboard first with a human gate, then produce and render the cut against the brand kit.
  For any video: an explainer from recorded flows, an ad from generated clips, or a cut of uploaded footage.
target: video
stages:
  - id: plan
    title: Storyboard
    rung: think
    permissionMode: default
    gate: human
    maxTurns: 40
    memory:
      categories: []
    prompt: >
      Read the ask, the attachments and the whole brand kit staged under public/brand, and write the
      storyboard for this video as storyboard.md. Ask a FRIDAY_QUESTION when a must-have is missing:
      length, format (16:9, 9:16 or 1:1), audience, or the call to action. Never invent a brand asset
      that is not in the kit; ask for it instead.

      Begin with a fenced ```overview block a non-technical reviewer can approve from: "Headline:",
      "Length:", "Format:", "Voice:", "Scenes:", "Generated:" (how many clips, stills, voice lines and
      music cues will be generated, with the estimated cost from the providers block) and "Effort:".
      Then one section per scene: its duration, the visual and where it comes from (a kit file by
      part and name; a product flow to record, as the steps a person would take; a generated clip
      with the provider and the exact prompt; or composition only), the on-screen text, the script
      line the voice reads, and the music cue. Keep the scene ids stable, "01" to "NN".
      Modify nothing but storyboard.md in this stage.
  - id: produce
    title: Produce
    rung: build
    permissionMode: acceptEdits
    retry: 1
    maxTurns: 120
    timeoutMin: 60
    app: true
    memory:
      categories: []
    prompt: >
      Produce the approved storyboard. For each scene, obtain its visual: copy the kit file from
      public/brand; record a product flow with friday-e2e against FRIDAY_APP_URL and use its
      recording; or generate a clip, still, voice line or music cue with friday-media into
      public/gen. Then write the composition from the storyboard using the theme and the scene
      components, keep src/storyboard data in step with storyboard.md, and render with npm run
      render. Every scene must match its storyboard entry in duration, text and source, and every
      colour and font must come from the theme.

      End with a FRIDAY_STAGE_RESULT whose evidence array has one item {"dir": "out", "manifest":
      "manifest.json", "title": "<the headline>"}. A cut without its MP4 is not done.
    check:
      command: npm run check
      judge:
        prompt: >
          Compare each scene's still in out/ against its storyboard entry: right visual and source,
          duration as written, on-screen text present and legible, brand colours and fonts from the
          theme, no placeholder or missing asset, and the MP4 present in the manifest. Report each
          scene that fails by its id.
      rounds: 5
      onExhausted: continue
      escalate:
        effort: xhigh
finalize:
  commit: true
  pr: skip
  sync: false
reflection:
  model: haiku
```

`runner/prompts.ts` adds the "Brand kit" section for every stage of a run whose workflow targets video, and a "Providers" block from sub-project 4 that lists what is connected with prices; until then the block says no provider is connected and every scene must come from the kit, a recording, or the composition.
`runner/prompts.ts` and `runner/lifecycle.ts` are large, so the prompt sections go in a new `runner/videoBlock.ts` in the pattern of `codeMapBlock.ts`, and the junction and kit staging in a new `runner/videoWorkspace.ts` called from one line in `lifecycle.ts`.
The Videos tab, the tab labels and the rail changes are sub-project 3; in this sub-project a video task is created from the board's dialog by choosing the Video workflow, still shows the Plan and Evidence labels, and still appears on the board, and that is acceptable for the exit criterion.

### The evidence size cap

`evidence.collectSet()` skips any file over `attachments.MAX_BYTES` (25 MB), and `MAX_SET_BYTES` is 100 MB, so a 1080p MP4 would be dropped without a word and the cut would show no player.
`collectSet()` gains a media cap, `MAX_MEDIA_BYTES` from `attachments.ts`, for the manifest's `video` file when it is an MP4 or WebM; the stills keep the 25 MB cap.
`MAX_SET_BYTES` rises to 600 MB so one cut plus its stills fits, `MAX_SET_FILES` (40) and `MAX_STEPS` (60) stay, and a video over the media cap becomes a visible failed evidence item with a message, never a silent drop.
The storage path for an MP4 that large is the streaming `saveFile()` from sub-project 1, not an in-memory read.

### Follow-ups

`followUpWorkflow(stagePrompt, maxTurns, pr)` gains a fourth parameter, the target, and a video variant when the last run's definition targets video: the revise stage's prompt adds "re-render with `npm run render`, refresh `out/manifest.json`, and end with the same evidence item Produce ends with", and its `maxTurns` and `timeoutMin` match Produce.
`ComposerState` (which already has `can_ask`) gains `target: 'code' | 'video'`, and the helper line under the box for a video task reads "Re-rendered once the change lands".
For a video task `reverify` is always false: the re-record that PR #179 limits to the branch's changed flows has nothing to replay, because a video repository commits no `e2e/friday` specs, and the recordings are made inside Produce and re-made by the revise stage when the change needs them.

### Contract

- `@friday/shared`: `REPO_ROLES` gains `video`; `WorkflowDef.target`; `ComposerState.target`; `SetupStepId` gains `video_render`, with its entry in `setup/steps.ts` modelled on `install-browser` and its rendering in `pages/settings/health/StepPanel.tsx`.
- `services/repos.ts`: `isProductRepo`, `PRODUCT_REPO_WHERE`, `productRepoCount`.
- `services/videoRepo.ts`: `ensureVideoRepo`, `themeFromNotes`, `stageKitInto`.
- `services/evidence.ts`: the media cap for a manifest's video.
- `seed-workflows/video.yaml` and `packages/server/video-template/`.
- No migration: `repos.role` exists, and the target lives inside the workflow definition JSON.

### Exit criterion

On the sandbox, with no provider connected: a Video task on the Friday project, a storyboard approved after one Change something, Produce records one real flow against the scratch Friday and renders a cut from the kit and that recording, the cut shows as an evidence set with the player and the scene stills, a Change something at the Produce gate produces a second cut, approval marks the task done with no pull request, and a follow-up produces a third cut.

## Sub-project 3: the Videos tab and the task page

### The Videos tab

A new project route, `/projects/:projectId/videos`, in `App.tsx` under `ProjectShell`, with a Videos entry in the project navigation in `layout/ProjectShell.tsx` beside Board, Docs, Chat and Memory, and a page at `pages/videos/` with a barrel at `pages/Videos.tsx`, the same convention as `pages/task/` and `pages/board/`.

The top of the page is one large prompt box, the shape of a chat landing page: a text area, a paperclip that attaches files the way the board's dialog does (owner `task`, kind `input`, adopted from a bucket when the task is created), three format chips (16:9, 9:16, 1:1), a length chip (15 s, 30 s, 60 s, longer), and a Generate button.
The chips are optional; an unset one is left for the storyboard to ask about.
A set chip is appended to the ask as one plain line ("Format: 9:16. Length: about 30 seconds.") so the storyboard reads it like anything else the person wrote.

Generate calls `POST /projects/:projectId/videos` with the text and the attachment bucket.
The route resolves the project's Video workflow, checks `startPreconditions()` for it, creates the task through `createTask()` with the text as the description, adopts the attachments, and starts it through `startTask()`, the same create-and-start path the board's dialog uses, then answers with the task and its run ids.
The task's title is the first sentence of the ask, cut at 80 characters; when the storyboard is approved, a new `runner/planTitle.ts` beside `runner/planEffort.ts` reads its Headline line and sets it as the title through `update()`, called from `runner/answers.ts` next to `applyPlanEffort()`, the way the plan's Effort line is already read back onto the task; `stage.ts` is not edited.
The page then opens the task page for the new task, so the person watches the storyboard being written in the stage chat.

Below the box, the project's videos: one card per video task, newest first, with the first still of its latest cut (or a placeholder before one exists), the title, and one status word derived from the task and its open gate: storyboarding, storyboard ready for you, producing, cut ready for you, done, failed.
A card opens the task page.
The list comes from `GET /projects/:projectId/videos`, a `VideoCard[]` the server builds from the tasks whose workflow targets video, their latest evidence set, and their open question.

When the project has no brand document, a banner at the top of the page says the project has no brand kit yet, links to Docs, and offers Start brand kit inline; Generate stays enabled, the run gets a neutral theme, and the storyboard's overview says the video has no kit.

Video tasks are hidden from the board: the board route in `routes/tasks.ts` drops tasks whose workflow targets video from `BoardData`, and the dashboard's review items keep them, so a storyboard or a cut waiting for a person still appears under Waiting on you (`pages/dashboard/NeedsYou.tsx`, and the number in `StatTiles.tsx`) with a link that opens the task page.
The board's New Task dialog (`pages/board/newTask/`: `NewTaskModal.tsx`, `AskStep.tsx`, `useNewTaskForm.ts`) stops offering the Video workflow in its picker.
Autopilot: the Videos tab never offers it and creates the task with it off, because a storyboard and a cut are human gates by design; the dialog's Autopilot switch is not shown for a video task.

### The task page

`TaskDetail` gains `target: 'code' | 'video'`, derived on the server from the task's workflow definition, or the last run's when the task has none.
The tab labels live in `pages/task/tabs/types.ts` (`TAB_LABELS`: Chat, Spec, Plan, Runs, Map, Evidence, Activity), and `tabs/TabBar.tsx` reads Storyboard for Plan and Cuts for Evidence when the target is video.
The Map tab (`tabs/map/`) stays on a video task: it shows the run's stages and is useful while a long render works, and nothing on it is repository-specific.
`rail/PropertiesRail.tsx` hides the pull request and repositories fields on a video task.
`tabs/evidence/EvidenceBar.tsx` hides Re-verify and Generate evidence on a video task, since both are flow concepts; a follow-up is the way to a new cut.

The Chat tab (`tabs/chat/ChatTab.tsx`) renders gates and evidence through `tabs/chat/StageView.tsx`, `thread/StageCard.tsx`, and `thread/PlanCard.tsx`, so the Storyboard label and the player show in the chat as well as in their own tabs.
`thread/evidence.tsx` and `components/Storyboard.tsx` become video-aware: when a set has a recording and steps with a start second, the player renders large with the scene strip beneath it, clicking a still seeks the player to that scene's start, and a Download button on the player links the recording's download route.
Compare is unchanged; scene ids are stable, so it already pairs scenes across cuts.

### Contract

- `@friday/shared`: `TaskDetail.target`, `VideoCard`, `VideoCreateBody`.
- `runner/planTitle.ts`: the Headline read-back.
- `POST /projects/:projectId/videos` and `GET /projects/:projectId/videos` in a new `routes/videos.ts`, calling `services/videos.ts` (`createAndStart`, `cards`, `statusWord`).
- `routes/tasks.ts`: the detail payload carries `target`; `BoardData`, built in that route, excludes video tasks.
- `runner/answers.ts` calls `planTitle.ts` on approval; no change to `runner/stage.ts`.

### Exit criterion

A person who has never seen a repository opens the Friday project's Videos tab, reads the no-kit banner or not, types an ask, picks a format, presses Generate, watches the storyboard arrive, approves it, plays the cut, jumps to a scene from its still, downloads the MP4, sends it back with a note, compares two cuts, files a follow-up from the box, and finds the video again on the Videos tab and under Waiting on you, never on the board, at desktop and phone widths.

## Sub-project 4: media providers

### The seam

`services/media.ts` is the barrel over `services/media/`:

- `types.ts`: `Capability` (`clip`, `still`, `voice`, `music`), `ProviderId` (`google`, `openai`, `elevenlabs`, `runway`, `kling`, `local`, `fake`), the four request shapes, and `MediaResult` (`file`, `provider`, `model`, `cost_usd`, `seconds`, `cached`).
  A `ClipRequest` is a prompt, a duration in seconds, an aspect, an optional resolution, an optional reference image path, and an optional model.
  A `StillRequest` is a prompt, an aspect, and an optional model.
  A `VoiceRequest` is text, a voice id, and an optional model.
  A `MusicRequest` is a prompt, a duration, and an optional model; a driver whose vendor has no duration parameter (Lyria) puts the length in the prompt or picks the fixed 30 s clip model, and returns the file at whatever length it came out, so the composition, not the driver, trims or loops the bed to the cut length.
  This replaces the earlier assumption that every music vendor takes a duration.
- `registry.ts`: every provider's models per capability with the per-unit price used for estimates, in one file, verified against the vendor's docs in that provider's step and dated.
  Prices are keyed on model and resolution, not model alone, because Veo and Kling price each resolution differently; a per-song or per-character price is a unit of its own.
- `drivers/<provider>.ts`: one module per provider implementing `MediaDriver` (`id`, `capabilities`, the operations it supports, and `test()` for the Settings button).
  A driver never writes outside the directory it is handed and never logs a key.
- `jobs.ts`: `submit()` inserts a `media_jobs` row as `pending`, runs the driver, records the vendor job id when the vendor is asynchronous, polls with backoff until done or a fifteen-minute timeout, saves the file as an attachment owned by `('task', taskId)` with kind `evidence` and set id null, copies it to the requested path, and marks the row `done` or `failed`.
  On boot, rows still `running` are resumed from their vendor job id or failed when the vendor has forgotten them.
- `cache.ts`: a `done` row with the same provider, model, and parameter hash serves the request from its attachment with no vendor call and `cached: true`.
- `budget.ts`: sums the run's `media_jobs.cost_usd`, adds the request's estimate from the registry, and refuses with a clear message when the sum exceeds the project's budget.

### Drivers and what each step verifies first

Prices and model ids are what the vendors published on 2026-09-30 (seen 2026-09-30); each driver's step re-verifies them before writing code and records one real call as a test fixture.
Items marked "to confirm in the driver step" were not verified by the research and are not to be treated as fact.

| Provider | Capabilities | Verify | Price seen 2026-09-30 |
|---|---|---|---|
| Google | clip (Veo 3.1), still (Gemini image), voice (Gemini speech), music (Lyria) | the long-running video operation and its polling; the Interactions API call Lyria is served through; that the `-preview` Veo ids are still current | Veo 3.1 standard $0.40 per second at 720p and 1080p, $0.60 at 4K; fast $0.10 at 720p, $0.12 at 1080p, $0.30 at 4K; lite $0.05 at 720p, $0.08 at 1080p; Lyria 3.5 $0.08 per full song, Lyria 3 clip $0.04 per fixed 30 s clip, Lyria 3 Pro $0.08 per song |
| ElevenLabs | voice, music, sound effects as `music` with a flag | the exact v4 speech model id string (to confirm in the driver step); the sound-effects endpoint's duration limit (to confirm in the driver step) | speech per 1k characters: v4 $0.08 (promotional $0.022 until 2026-10-12), v4 Turbo $0.04 (promotional $0.011), v3 $0.08, v2 multilingual and Flash/Turbo $0.04; music $0.15 per minute; sound effects $0.12 per minute |
| Runway | clip (image-to-video, and text-to-video where offered) | the two rates below, which come from search snippets and are to confirm in the driver step; which models accept text-to-video (to confirm in the driver step); the async task shape | credits are $0.01 each; gen4.5 12 credits per second ($0.12); gen4_turbo 5 credits per second ($0.05) |
| Kling | clip | the official price, since the figures seen are third-party (to confirm in the driver step); durations | model id `kling-v3`; std $0.1764 per second, pro $0.2352, 4k $0.441, audio adds 50 percent on std and pro, billed by prepaid packages from $9.80 (third-party guide, not Kling's own page); unverified against Kling's live API - press Test before relying on it |
| OpenAI | still, voice | the exact API id strings for the image models (to confirm in the driver step); the speech model is `gpt-4o-mini-tts` | per image and per character; no video capability remains |
| Local | clip, still, voice | ComfyUI's prompt, history, and view endpoints and the workflow JSON for the three models below; the OpenAI-compatible speech route the Kokoro server exposes | free |
| Fake | clip, still, voice, music | nothing; writes fixture files | free |

Model ids by provider, as seen on 2026-09-30:

- Google clips: `veo-3.1-generate-preview`, `veo-3.1-fast-generate-preview`, `veo-3.1-lite-generate-preview`; still `gemini-3.1-flash-image`, `gemini-3.1-flash-lite-image`, `gemini-3-pro-image`; speech `gemini-3.8-flash-tts`, `gemini-3.8-flash-lite-tts`, `gemini-3.1-flash-tts-preview`; music `lyria-3.5`, `lyria-3-clip-preview`, `lyria-3-pro-preview`.
- Google music has no numeric duration parameter and is served through the Interactions API; output is MP3 or WAV carrying a SynthID watermark.
  `lyria-3.5` makes a full song of about a couple of minutes with its length steered only by the prompt, and `lyria-3-clip-preview` is a fixed 30 s.
- ElevenLabs music: `music_v1` (default), `music_v2`, `music_v2_5`, with `music_length_ms` from 3000 to 600000 (3 s to 10 min), prompt-based generation only, not composition plans.
- Kling authenticates as the plan first assumed: an AccessKey and a SecretKey from `kling.ai/dev/api-key` (the secret is shown once), signed into an RFC 7519 JWT and sent as a Bearer token.
- Runway's `gen4_turbo` is image-to-video only per a secondary source, and `gen4.5` is described as both text-to-video and image-to-video; both are to confirm in the driver step.
  Runway's API also lists `wan3`, `seedance2`, `hailuo3`, Aleph 2.0, and `gemini_omni_flash`; they are out of scope for the first Runway driver.
- OpenAI stills: "GPT-Image-2.5 Sunburst" (most capable) and "GPT-Image-2.5 Flare" (fast); the driver's ids are `gpt-image-2.5-sunburst` and `gpt-image-2.5-flare`.

Findings from the driver step, 2026-09-30:

- Kling's wire shapes (endpoints, body fields, task states) came from third-party copies because the official docs site did not render.
  Its registry rows are `confirmed: false`, and Settings, Media providers shows "Unverified against Kling's live API - press Test before relying on it" on the Kling row.
- Runway's prices are confirmed on the official page: $0.12 per second for `gen4.5` and $0.05 per second for `gen4_turbo`.
  `gen4_turbo` is image-to-video only.
  Runway documents task status updates at most every 5 s, so the driver declares `pollMs: 5000` and `jobs.ts` never polls it faster.
- Google image, speech, and Lyria calls all use the Interactions API; Veo uses the long-running operation.
  A Veo request with no resolution is sent at 720p, and the registry prices it at 720p.
- ElevenLabs speech models are `eleven_v4` and `eleven_v4_turbo`; sound effects use `eleven_text_to_sound_v2`.
- Local's LTX option is listed in the registry but not yet wired to a ComfyUI workflow; Wan 2.2 and FLUX.2 klein are.
- The Local install list: ComfyUI at `127.0.0.1:8188` with `wan2.2_ti2v_5B_fp16`, `flux-2-klein-4b-fp8`, `umt5_xxl_fp8_e4m3fn_scaled`, `qwen_3_4b`, `wan2.2_vae`, and `flux2-vae`, and Kokoro-FastAPI v0.8.0 at `localhost:8880`.
- Local clips: Wan 2.2 TI2V 5B through ComfyUI's native template "Wan2.2 5B video generation", with `wan2.2_ti2v_5B_fp16.safetensors`, `umt5_xxl_fp8_e4m3fn_scaled.safetensors`, and `wan2.2_vae.safetensors`; it runs in 8 GB with offloading and is fine on 16 GB, so it is the default local clip model.
- Local clips, second option: LTX-2.3-22b-distilled-1.1 `transformer_only_fp8_scaled` (about 25 GB on disk) with the `gemma_3_12B_it_fp8_scaled` text encoder (13.2 GB) or an FP4 encoder; FP8 needs a 40-series card (the RTX 4080 SUPER is one), and it is tight on 16 GB, needing offloading and system RAM headroom.
  An LTX 2.5 exists and is a later option.
- Local stills: FLUX.2 [klein] 4B (about 13 GB, fits) is the default; the 9B at FP8 (about 15 GB) is marginal.
- Local voice: Kokoro-FastAPI v0.8.0 exposes an OpenAI-compatible `/v1/audio/speech` and outputs MP3, WAV, Opus, FLAC, or PCM; the model is Kokoro-82M v1.0, Apache 2.0, with 54 voices.

The Fake driver is selectable in a project's Video tab as "Dry run", so a storyboard and a cut can be produced with no spend, and it is what every server test uses.

### Keys and settings

New instance settings: `gemini_api_key`, `openai_api_key`, `elevenlabs_api_key`, `runway_api_key`, `kling_access_key`, `kling_secret_key`, `comfyui_url`, and `local_speech_url`; every key is in `MASKED_KEYS`, the two URLs are not.
`routes/system.ts` gains the new keys in `SETTING_KEYS` and every secret in `MASKED_KEYS`.
Settings > Integrations (`pages/settings/Integrations.tsx`) gains a Media providers section: one row per provider with its key fields, a Test button that calls `driver.test()`, and a status line; the Local row shows whether each URL answers.
Google's row says plainly that Veo and Lyria have no free tier (some Google image and speech models have limited free access).

Migration `0057-projects-video` adds `projects.video TEXT` holding JSON `{ footage, stills, voice, music, budget_usd }`, each capability a `{ provider, model, voice_id? }` or null.
Project settings gains a Video tab with one select per capability over the connected providers' models from the registry, a default voice, and the budget, default 10 dollars.
The storyboard can name a provider per scene, which wins over the project default.

### The shim and the run token

Migration `0058-runs-token` adds `runs.token TEXT`.
`lifecycle.ts` generates a random token when a run starts and nulls it when the run ends, and the stage environment gets `FRIDAY_API_URL` and `FRIDAY_RUN_TOKEN` where `ctx.stageEnv` is built in `runner/stage.ts` (next to the `FRIDAY_APP_*` and shim PATH entries), through a small `runner/stageMediaEnv.ts` so `stage.ts` gains one line rather than a block.
The token survives a restart because it is on the row, so a reattached stage's shim calls keep working.

`routes/media.ts` mounts before `requireAuth`, like the auth router, and authenticates every request by the run token against an active run.
`POST /api/media/:kind` takes the request shape for that kind plus `scene`, `stage_id`, and `out`, a path that must resolve inside the run's worktree, and answers with the `MediaResult` or a structured error with a code (`no_provider`, `over_budget`, `vendor_refused`, `vendor_timeout`, `bad_request`).

`toolShims.ts` writes `friday-media` beside `friday-e2e`, a dependency-free Node script in `packages/server/bin/friday-media.mjs`.
Its commands are `clip`, `still`, `voice`, and `music`, each with `--scene`, `--out`, the request's fields as flags, and an optional `--provider` and `--model`; it prints the result as JSON on success and the error JSON with exit code 1 on failure, and it blocks until the file exists.

### The prompt block

The Providers block, built in `runner/videoBlock.ts` and rendered by `runner/prompts.ts`, for a video run, lists each connected capability with its provider, model, and price per unit, the project's budget and what this run has spent, and the Dry run choice when it is selected.
Produce's prompt gains one rule: on a vendor refusal, reword the prompt once; on a second failure or an over-budget answer, ask a FRIDAY_QUESTION naming the scene.

### Cost everywhere it is read

The Runs tab shows media spend beside agent spend per run, computed from `media_jobs`.
`usage.ts` adds media spend per day to the Usage page.
The storyboard's overview block carries the estimate the Providers block made possible.

### Contract

- `@friday/shared`: `Capability`, `ProviderId`, `MediaJob`, `ProjectVideoSettings`, the settings keys, `Run.media_cost_usd`.
- Migrations `0056-media-jobs`, `0057-projects-video`, `0058-runs-token`, in that order, with `db/rows.ts` for each.
- No new `BuiltinAgentKey`: nothing in this plan calls `runAs()`; add one only if a step later does.
- `routes/media.ts`, `services/media.ts` and `services/media/`, `packages/server/bin/friday-media.mjs`.
- Settings keys (`SETTING_KEYS` and `MASKED_KEYS` in `routes/system.ts`), the Integrations section, and the project Video tab.

### Exit criterion

The Friday launch video produced end to end on this machine: the kit from sub-project 1, two real recorded flows, a voiceover from ElevenLabs or Local, a music bed from Google or ElevenLabs (trimmed or looped to the cut length in the composition, since Lyria has no duration parameter), one generated b-roll clip from any connected footage provider, rendered at 1080p, followed by one follow-up that changes the music and yields a cut whose Compare shows only audio changed, with the media spend shown on the run.

## The steps

Each sub-project is one branch off the previous one until the previous merges: `friday/video-1-brand-kit`, `friday/video-2-workflow`, `friday/video-3-task-page`, `friday/video-4-providers`, in the worktree `C:\Users\Jwal\Desktop\Friday-video`.
Steps in the same wave touch disjoint files and run at the same time.
The session gates and commits each step; agents never commit.

| Step | Wave | What | Files | Model |
|---|---|---|---|---|
| 0 | 1 | This document, the worktree, the shared types for sub-project 1, the migration `0055-docs-part` and `rows.ts` | `docs/`, `packages/shared/src/api.ts`, `db/migrations.ts`, `db/rows.ts` | the session |
| 1 | 1 | Attachments: the allow-list, the media cap, the streaming upload path with `saveFile()`, the SVG headers, tests | `services/attachments.ts`, `routes/attachments.ts`, their tests | sonnet |
| 2 | 1 | Docs: `part`, `brandKit`, `stageBrandKit`, `brandPromptSection`, the notes template and route, `part` on create and patch, the raised cap and message in `create`, portability, tests | `services/docs.ts` (one re-export, `part` on create), `services/docsBrand.ts`, `routes/docs.ts`, `services/portability/projectExport.ts`, `services/portability/projectImport.ts`, their tests | sonnet |
| 3 | 1 | The Docs tab: the Brand kit section and Start brand kit, the `DocList` split, the `UploadForm` labels and part select, `part` in `uploadDoc`, the SVG, audio and font renderers, tests | `pages/docs/DocList.tsx`, `pages/docs/UploadForm.tsx`, `pages/docs/helpers.tsx`, `pages/docs/Docs.tsx`, `pages/docs/DocPane.tsx`, tests | sonnet |
| 4 | 1 | Integration, the four checks, the sandbox check of the exit criterion, the map refresh, the pull request | everything in sub-project 1 | the session |
| 5 | 2 | The video template: the Remotion project, the theme generator's input contract, the scene components, the render and smoke scripts, the manifest writer; proven by rendering a sample locally | `packages/server/video-template/` | opus |
| 6 | 2 | `videoRepo.ts`: scaffold, register, `themeFromNotes`, `stageKitInto`; `isProductRepo` and the eight counting sites; the read-only Repositories row; the `video_render` Health step; tests | `services/videoRepo.ts`, `services/repos.ts`, `services/tasks.ts`, `services/startTask.ts`, `workflow-schema.ts` (the `resolveWorkflowScopes` caller), `runner/lifecycle.ts` (the count caller), `runner/workspace.ts`, `runner/leadBoard.ts`, `services/codeMap/status.ts`, `services/codeMap/sync.ts`, `services/setup/steps.ts`, `pages/settings/health/StepPanel.tsx`, `pages/projectSettings/RepositoriesTab.tsx`, tests | sonnet |
| 7 | 2 | The workflow: `target` in the schema and the editor, `video.yaml`, repository resolution and preconditions, the worktree junction and kit staging called from `lifecycle.ts`, the Brand kit prompt section, the follow-up variant (the extra `followUpWorkflow` parameter), `ComposerState.target` and `reverify` off for video; tests through the runner fixtures | `workflow-schema.ts`, `seed-workflows/video.yaml`, `startTask.ts`, `runner/lifecycle.ts` (one call), `runner/videoWorkspace.ts`, `runner/videoBlock.ts`, `runner/prompts.ts` (one call), `runner/followups.ts`, `taskChat.ts`, `pages/WorkflowEditor.tsx`, tests | opus |
| 7b | 2 | The evidence size cap: a media cap for a manifest's MP4 in `collectSet()`, `MAX_SET_BYTES` raised, a visible failure instead of a silent drop, tests with a 30 MB video | `services/evidence.ts`, `services/attachments.ts`, tests | sonnet |
| 8 | 2 | Integration, the four checks, the sub-project 2 exit criterion on the sandbox with real Claude, the map refresh, the pull request | everything in sub-project 2 | the session |
| 9 | 3 | The videos service and routes: create-and-start on the Video workflow with the attachment bucket (Autopilot off), the title rule and the Headline read-back, the cards with their status word, the board exclusion, the dialog's picker and Autopilot switch, tests | `services/videos.ts`, `routes/videos.ts`, `routes/tasks.ts`, `runner/planTitle.ts`, `runner/answers.ts` (one call), `pages/board/newTask/NewTaskModal.tsx`, `pages/board/newTask/AskStep.tsx`, `pages/board/newTask/useNewTaskForm.ts`, tests | sonnet |
| 10 | 3 | The Videos page: the route and navigation entry, the prompt box with paperclip and chips, Generate opening the task, the cards, the no-kit banner, the dashboard strip and Waiting-on-you number keeping video tasks, tests | `App.tsx`, `layout/ProjectShell.tsx`, `pages/videos/`, `pages/Videos.tsx`, `pages/dashboard/NeedsYou.tsx`, `pages/dashboard/StatTiles.tsx`, tests | sonnet |
| 11 | 3 | `TaskDetail.target`, the tab labels (Map stays), the rail fields, the evidence bar | `routes/tasks.ts`, `pages/task/tabs/types.ts`, `pages/task/tabs/TabBar.tsx`, `pages/task/rail/PropertiesRail.tsx`, `pages/task/tabs/evidence/EvidenceBar.tsx`, tests | sonnet |
| 12 | 3 | The video-aware evidence block: the large player, the seeking strip, Download, in the Chat tab and the Evidence tab | `pages/task/thread/evidence.tsx`, `pages/task/thread/StageCard.tsx`, `pages/task/thread/PlanCard.tsx`, `pages/task/tabs/chat/StageView.tsx`, `components/Storyboard.tsx`, tests | sonnet |
| 13 | 3 | Integration, the four checks, the sub-project 3 exit criterion at both widths, the pull request | everything in sub-project 3 | the session |
| 14 | 4 | The media seam: types, registry, jobs with polling and boot resume, cache, budget, the Fake driver, the three migrations (`0056-media-jobs`, `0057-projects-video`, `0058-runs-token`, ids re-checked at branch time), the run token, `routes/media.ts`, the shim, tests | `services/media.ts`, `services/media/`, `routes/media.ts`, `bin/friday-media.mjs`, `toolShims.ts`, `runner/lifecycle.ts` (token), `runner/stageMediaEnv.ts`, `runner/stage.ts` (one line at `ctx.stageEnv`), `db/`, tests | opus |
| 15 | 4 | Settings: the instance keys and the Media providers section with Test, the project Video tab, media spend on the Runs tab and Usage | `routes/system.ts` (`SETTING_KEYS`, `MASKED_KEYS`), `pages/settings/Integrations.tsx`, `pages/projectSettings/VideoTab.tsx`, `services/usage.ts`, `tabs/runs/`, tests | sonnet |
| 16 | 4 | One driver per agent, in parallel, each verifying its vendor's docs first, recording one real call as a fixture, and filling its registry rows: Google, ElevenLabs, Runway, Kling, OpenAI, Local | `services/media/drivers/<provider>.ts`, `registry.ts`, fixtures | sonnet, six agents |
| 17 | 4 | The Providers prompt block, the estimate in the storyboard overview, the refusal and budget rules in Produce | `runner/videoBlock.ts`, `runner/prompts.ts` (one call), `seed-workflows/video.yaml` | sonnet |
| 18 | 4 | Integration, the four checks, the launch video end to end, the map refresh, `docs/architecture.md`, the pull request | everything | the session, haiku for the docs |
| sweep | each | After each sub-project: a grep sweep that no file this plan touched crossed 400 lines, that no em dash entered the docs, and that the `is_reference` sites list above is still complete | read-only | haiku |

**Status:** planned on 2026-09-16, refreshed against the code and the provider facts on 2026-09-30 (seen 2026-09-30).
Built on 2026-09-30: sub-projects 1 to 4, each checked end to end on a sandbox (sub-projects 2 and 3 with real Claude runs and real renders, sub-project 4 with the Fake provider).
Still open: the drivers were written from each vendor's documentation with no paid calls, so each needs its Test button pressed once keys are entered (Kling least certain), and the sub-project 4 exit criterion, the Friday launch video with real voice, music and recorded flows, has not been run.

## Verification

Every step: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, all green.

Step 1 proves a 30 MB WAV streams to disk with the right hash and row, a 30 MB PNG is refused at the small cap, an aborted stream leaves no temp file and no row, and an SVG download carries the sandbox header.

Step 2 proves `part` is refused on a reference document, the notes document is created once, `stageBrandKit()` lays files out by part, and an exported project re-imports its kit with parts intact.

Step 6 proves a project with only a video repository has a product repository count of zero, `resolveStartRepos()` never returns the video repository for a code workflow, and the scaffold is idempotent.

Step 7 proves, through the runner fixtures and mocked Claude, that a video task starts on the video repository with no other repository in the project, that the worktree has the junction and the staged kit, that Produce's evidence item becomes a set with a recording and per-scene stills, and that a follow-up on a video task carries the re-render instruction.

Step 7b proves a cut with a 30 MB MP4 in its manifest becomes a set with a playable recording, and that a video over the media cap fails visibly.

Step 9 proves that the videos route creates the task on the project's Video workflow and starts it in one request, adopts the bucket's attachments, refuses a project whose Video workflow is missing, that the created task is absent from `BoardData` and present in the dashboard's review items once its gate opens, and that the first storyboard version's Headline becomes the title.

Step 14 proves, with the Fake driver, the token check (a wrong or ended run's token is refused), the output path check (a path outside the worktree is refused), the cache hit, the budget refusal, and the boot resume of a `running` job.

Each driver step proves its recorded call parses into a `MediaResult` and that `test()` distinguishes a bad key from a network failure.

Sub-project exit criteria run on a sandbox copy of the live database, the way earlier programmes did, never on the live instance.
The final one is the launch video, watched by Jwal.

## Out of scope

- Per-scene controls, a timeline editor, and a render progress bar; the stage chat's tool rows show the render running.
- Friday installing ComfyUI or downloading model weights; the Local driver talks to what the person installed.
- Per-project vendor keys; keys are per instance.
- Sora and any OpenAI video capability.
- Word-level caption timing from speech alignment; on-screen text comes from the storyboard's lines.
- Publishing a cut anywhere; the deliverable is the MP4 on the ticket.
- Multi-language versions of one video.
- A drafter that guesses a video ask typed into the board's dialog should use the Video workflow; the Videos tab is the one entry that picks it.
