# Memory Categories Plan

Friday's memory is retrieved per task, but not per workflow.
A verify stage and a sync stage of the same task get the same notes and the same lessons, ranked against the same task text.
This plan gives every lesson and every note a category, lets a workflow stage say which categories it wants, and makes both stores browsable by category.

Companion to [the memory plan](memory-plan.md), whose seven phases this builds on.
Every change here lands inside the existing learning, memory, runner, and workflow services.

## What already exists

- The `lessons` table holds one row per structured lesson: situation, symptom, rule, tier, provenance, confidence, counts, and a JSON `scope` with `stage_ids`, `workflow`, `keywords`, and `files`.
- `scoreLesson` in `services/learning/ranking.ts` adds 4 for a stage id match, 2 for a workflow name match, up to 4 for keyword hits, and confidence times 3.
  `selectLessons` keeps everything above 2.2, takes the best eight, and `lessonsBlock` renders them under a 2500 character budget.
- The post-mortem and the reflection agent both write `scope.workflow` from the run and ask the model for `stage_ids`.
- The markdown tiers are parsed into units and ranked by token overlap with the task text in `services/memorySelect.ts`.
  Nothing about the stage or the workflow reaches that ranking.
- Workflows are per-project copies of the same seven seeds, so a workflow name (`Bugfix`, `Feature`) already works as a cross-project label.
  A `StageDef` carries id, title, model, permissions, tools, gate, retry, turns, timeout, prompt, an optional check, and an optional `app` flag.
- The Lessons tab lists every lesson in one flat list, most confident first, with a tier badge and the scope's stage ids and keywords as text.

## What is wrong, measured on the live instance on 2026-09-06

- 194 lessons are active.
  176 of them (91%) carry neither a workflow nor a stage id, because the one-time import had no way to know either.
  Only the 18 post-mortem lessons are scoped to a workflow and a stage.
- For those 176, ranking is keyword overlap plus a flat 1.5 from their neutral confidence.
  A sync stage merging main and a plan stage designing a feature get the same candidates.
- The imported lessons are about very different things: 30 of the original 118 project bullets were about testing, others about architecture, process, tooling, and product rules.
  Nothing records which is which, so eight architecture aphorisms can fill the eight slots of a verify stage.
- The Lessons tab has no filter.
  194 entries in one list cannot be curated; retiring the weak ones means scrolling past the strong ones.
- Four of the seven built-in workflows (`Dependency upgrade`, `Investigate`, `Refactor`, `Release prep`) have never run.
  Runs so far: `Feature` 58, `Bugfix` 42, `Follow-up` 26, `Quickfix` 5.
  Whatever a workflow needs from memory, it cannot say so today.
- `times_injected` is 0 on every lesson: no run has finished since the retrieval code went live, so the current ranking's quality is unmeasured too.

## Decisions

- **One closed vocabulary of categories, shared by both stores.**
  `testing`, `verification`, `git`, `tooling`, `architecture`, `data`, `ui`, `process`, `domain`, `general`.
  Declared once in `packages/shared/src/api.ts` as `LESSON_CATEGORIES`, with a one-line meaning each, so the server, the web, the prompts, and the YAML all agree.
  A closed set is filterable, testable, and small enough for a cheap model to pick from; free-form tags stay what `scope.keywords` already is.
- **A lesson has exactly one category, stored as a column.**
  `lessons.category` is a column, not a key inside `scope`, so it can be indexed, counted, filtered in SQL, and exported without parsing JSON.
- **Categories are assigned by the writer, with a deterministic fallback.**
  The reflection agent, the post-mortem agent, and the human create form pick one.
  When they do not, or pick something outside the vocabulary, `classify()` assigns one from a keyword table.
  The same classifier backfills every existing lesson once at boot and categorises imported bundles.
  It is a pure function with fixture tests against real live lessons, not a model call.
- **The workflow decides what a stage wants.**
  A `StageDef` gains `memory: { categories: [...] }`, optional, round-tripped through YAML like `app` and `check`.
  When absent, `stageCategories(stage)` derives a default from the stage id and title, so every built-in and every follow-up gets sensible affinities without touching the seeds.
  A workflow's `reflection` block gains an optional `focus: [...]` so a workflow can steer what its reflection agent looks for.
- **Category is a strong signal, not a filter.**
  A lesson in a wanted category gains 1.5; a lesson in an unwanted one loses 0.75; `general` is never penalised.
  A stage id hit (4) and keyword hits (up to 4) still outrank it, so a lesson that names the exact stage always wins.
  At most three lessons per category reach one prompt, so eight slots are never one topic.
- **Notes are categorised by file.**
  A markdown file named after a category (`testing.md`, `git.md`) in any tier is that category's notes.
  Its units gain a fixed boost when the stage wants that category.
  The compose box writes to the chosen category's file; `lessons.md` stays the home of uncategorised notes; `always.md` stays pinned.
  No new store, no schema, and the Memory page already lists files.
- **The seeds stay as they are.**
  The derived defaults give the built-in stages the categories their YAML would spell out.
  Spelling them out would need another destructive rewrite of every project's built-in copies (`migrateBuiltinWorkflows`, currently v5), which is not worth doing for a field the default already covers.
  The next seed refresh that happens for another reason can add explicit `memory` blocks.
- **No file grows past about 400 lines.**
  The classifier and the stage defaults go in a new `services/learning/categories.ts`; the Lessons tab's filter bar goes in a new `pages/lessons/` folder with a barrel at the old path if `Lessons.tsx` passes the limit.

## The vocabulary

| Category | Means | Typical stage |
| --- | --- | --- |
| `testing` | tests, fixtures, mocks, flakiness, coverage | test, verify, review, prove |
| `verification` | running the product, evidence, browser and device flows, screenshots | verify, reproduce, baseline, prove |
| `git` | branches, merges, conflicts, lockfiles, pull requests | sync |
| `tooling` | build, lint, typecheck, CLI, environment, paths, packaging | implement, fix, upgrade, refactor |
| `architecture` | where code goes, module boundaries, patterns to mirror | plan, implement, review, refactor |
| `data` | schema, migrations, rows, JSON columns, queries | implement, fix, refactor |
| `ui` | layout, components, copy, accessibility, pixel details | implement, verify |
| `process` | how to work: scope, planning, questions, docs, review habits | plan, review, investigate, report |
| `domain` | product and business rules | plan, implement, investigate |
| `general` | nothing above fits | every stage, never penalised |

Derived stage defaults, by whole word in the stage id or title: `test` gives testing; `verify`, `prove`, `reproduce`, `baseline` give verification and testing; `sync`, `merge` give git; `plan`, `design`, `survey`, `gather` give architecture and process; `review` gives testing, architecture, and process; `implement`, `fix`, `refactor`, `upgrade`, `revise`, `prepare` give architecture, data, ui, and tooling; `investigate`, `report` give process and domain.
A stage matching nothing wants everything, and scoring adds nothing.

## Phase 1 - Every lesson has a category

Foundation.
Ships first.

### Schema

- Migration `0040-lessons-category` (or the next free id at merge time): `lessons` gains `category TEXT`, nullable.
  Null means "not classified yet"; every writer sets one, and the boot backfill clears the rest.
  `rows.ts`, `LessonRow`, and the shared `Lesson` type follow; `toLesson` maps a null to `general` so the API never shows a hole.
- `idx_lessons_category` on `(project_id, category)`.

### Service

- New `services/learning/categories.ts`:
  - `LESSON_CATEGORIES` re-exported from shared, with `isCategory(x)`.
  - `classify(text): LessonCategory`: tokenises situation, rule, symptom, and keywords; scores each category by hits in its stem table; ties break in a fixed order (testing, verification, git, data, ui, tooling, architecture, process, domain); no hit is `general`.
  - `stageCategories(stage: Pick<StageDef, 'id' | 'title' | 'memory'>): LessonCategory[]`, the explicit list when present, else the derived default, else `[]`.
  - `backfillCategories()`: classifies every row where `category IS NULL`; called at boot after `memoryImport.importAll()`; idempotent by construction.
- `upsertLesson` accepts `category`, validates it, and falls back to `classify()`.
  A fingerprint rewrite keeps the existing category unless the new input names one.
- `editLesson` accepts `category` in its patch.
- The reflection prompt and the post-mortem prompt list the vocabulary with its meanings and add `"category":"..."` to their JSON markers.
  The server validates and falls back to `classify()`.
- `memoryImport.importTier` and portability's import set the category through the same path.
  `projectExport` carries the column.
- The human create route (`POST /projects/:id/lessons`) accepts an optional `category`.

### Tests

- `categories.test.ts`: twelve live lessons as fixtures classify as expected; an empty string is `general`; ties resolve deterministically; `stageCategories` derives the table above from the seven seeds and the follow-up workflow, and an explicit list wins.
- `lessons.test.ts`: `upsertLesson` stores a given category, classifies when none is given, rejects an unknown one to the classifier's answer.
- `reflection.test.ts` and `postmortem` tests: a reply with a category stores it; a reply without one is classified.
- A migration test: a database with unclassified rows gets them classified once at boot and a second boot changes nothing.

### Exit criterion

After one boot on the live instance, every lesson carries a category, and `SELECT category, COUNT(*) FROM lessons GROUP BY 1` shows the spread.

## Phase 2 - The workflow stage chooses what it receives

### Workflow definition

- `StageDef.memory?: { categories: LessonCategory[] }` in `workflow-schema.ts` and the shared mirror.
  Unknown names are dropped, an empty list is omitted, so a YAML without the field round-trips unchanged.
- `WorkflowDef.reflection` becomes `{ model: string; focus?: LessonCategory[] } | false`.

### Ranking

- `StageContext` gains `categories: LessonCategory[]`.
  `scoreLesson` adds 1.5 when the lesson's category is wanted, subtracts 0.75 when the stage wants something and the lesson's category is neither wanted nor `general`.
- `selectLessons` caps each category at three within the eight.
- `lessonsBlock` takes the stage definition (or the categories) and renders each line's category in its metadata so the agent sees why it is there.
- `runner/prompts.ts` passes `stageCategories(stage)` for workers and for the judge round.

### Notes

- `memorySelect.promptBlock(project, ctx, budgets)` reads `ctx.categories`.
  In `tierSection`, a unit from a file named after a wanted category scores 3 more than its overlap alone; the pinned `always.md` and the whole-tier-fits path are unchanged.
- Chat and the whiteboard pass no categories and behave as today.

### Reflection focus

- When the workflow's `reflection.focus` is set, the reflection prompt says which categories to prefer and that anything else must be striking to be worth a line.

### Tests

- `ranking.test.ts`: a wanted category beats an unwanted one at equal confidence; a stage id hit still beats a category hit; the per-category cap holds; `general` is never penalised.
- `memorySelect.test.ts`: a `git.md` unit outranks an equally overlapping `lessons.md` unit for a stage wanting git, and ties with it for a stage wanting nothing.
- `workflow-schema.test.ts`: `memory.categories` and `reflection.focus` round-trip through YAML; unknown names are dropped.
- Runner prompt tests: a sync stage on a project with git and architecture lessons of equal confidence carries the git ones first.

### Exit criterion

The prompt preview in the workflow editor shows a sync stage carrying git lessons and a verify stage carrying testing and verification lessons for the same task.

## Phase 3 - Writing by category

- `memory.addEntry(tier, project, text, attribution, category?)` appends to `<category>.md`, creating it with a `# <Category>` heading when missing; without a category it appends to `lessons.md` as today.
- The compose box on the Memory page gains a category select beside the tier select, defaulting to none.
- The optimizer's prompt names the category files as the preferred topic files and tells it to keep `always.md` untouched.
- The Memory page lists category files with a small category badge, after `always.md` and `lessons.md`.

### Tests

- `memory.test.ts`: an entry with a category lands in that file with the same dated format; the file is created once; an entry without a category still lands in `lessons.md`.
- `Memory.test.tsx`: choosing a category posts it.

### Exit criterion

A note written from the compose box as `git` shows up in `git.md`, and the next sync stage on that project carries it ahead of unrelated notes.

## Phase 4 - Seeing categories

### Lessons tab

- A filter bar above the list: category chips with counts, and selects for workflow, stage, tier, and provenance.
  Filters combine; the active set is in component state, not the URL.
- Each lesson shows a category badge; clicking it opens a select that patches the category.
- `stats()` adds `by_category` so the chips carry counts without a second query.
- The empty state for a filtered list says what is filtered.

### Workflow editor

- The stage's Advanced panel gains a "Memory" row: a multi-select of categories, showing the derived default as the placeholder when none is chosen, with a "reset to default" affordance.
- The workflow-level settings gain the reflection focus multi-select beside the reflection model.

### Copy and docs

- The Memory page's explanation and `TIER_INFO.lessons` mention categories.
- `docs/architecture.md` describes memory as retrieval over two stores, per stage category.

### Tests

- `Lessons.test.tsx`: chips filter the list; a category patch calls the API and refetches.
- `WorkflowEditor.test.tsx`: the memory row shows the derived default and saves an explicit choice.

### Exit criterion

A person can open the Lessons tab, click `architecture`, retire the weak ones in two minutes, and see a sync stage's preview carry none of them.

## Later

- **Path scope by category.** Once stages record the files they touched (memory plan, Phase 7), categories like `data` and `ui` can be inferred from paths as well as words.
- **Per-stage budgets.** `memory.budget` on a stage, for a stage that wants less context than the defaults.
- **Explicit seeds.** Add `memory` blocks to the seven YAML files the next time the built-ins are rewritten anyway.

## Risks

- **The classifier mislabels.** It is a heuristic over a small vocabulary.
  The Lessons tab lets a human change a category in one click, and the fixture tests pin the behaviour on real lessons.
- **A penalty hides a lesson that applies.** The penalty is small next to a stage or keyword hit, `general` is exempt, and a lesson wrongly penalised for one stage still reaches the stages that want its category.
- **A custom workflow with unusual stage names gets no defaults.** It wants everything and behaves exactly as today until its author picks categories in the editor.
- **YAML in the marketplace carries a category Friday does not know.** Unknown names are dropped at parse time, so the workflow still loads.

## Execution

- Work happens on the `friday/memory-categories` branch in a sibling worktree, `C:\Users\Jwal\Desktop\Friday-memory-categories`, so the live instance and other sessions are untouched.
- Sub-agents implement, with a model matched to each task (sonnet for the phases, haiku for the docs pass); they never commit, stash, checkout, reset, or clean.
  The session verifies with typecheck, lint, format check, and the tests, then commits one commit per phase.
- Waves, by disjoint file scope: Phase 1 alone; then Phase 2 (ranking, memorySelect, prompts, workflow-schema) with Phase 3 (memory.ts, the memory routes, the compose box); then Phase 4; then docs.
- Merge `origin/main` before the pull request; the migration id is taken at merge time, never assumed.

## Status

- 2026-09-06: plan written; nothing implemented.
- 2026-09-06: Phases 1 to 4 landed on `friday/memory-categories`, one commit per phase.
  Deviations from the plan:
  - The server keeps a runtime mirror of `LESSON_CATEGORIES` in `services/learning/types.ts` because the server may only `import type` from the shared package; a test pins the mirror to the shared list.
  - The Lessons tab split landed as `pages/lessons/` with `Lessons.tsx` as the barrel; the compose box moved to `pages/MemoryCompose.tsx` (not a `pages/memory/` folder, because the repository ignores any folder named `memory/`); the manual-entry code moved to `services/memoryEntry.ts`.
  - The compose box does not offer `general` as a file to write to; it is the classifier's fallback, not a topic.
  - The workflow editor's derived-default hint mirrors the server table in `pages/stageMemoryDefaults.ts`, with the server as the authority at run time.
  - The click-to-edit category select on a lesson card opens on click like every other select rather than auto-opening.
