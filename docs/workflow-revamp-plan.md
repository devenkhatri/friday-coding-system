# Workflow Revamp Plan

Three changes to how workflows are built and run, shipped in the order that keeps main green after every step.

1. Replace parallel stages with check loops, so any stage can be independently verified and sent back for revision.
2. Add describe-to-generate: a text box where a human describes the workflow they want and an agent drafts it.
3. Rebuild the workflow editor around progressive disclosure and a pipeline rail.

Each phase has an exit criterion.
A phase is not done until its criterion holds.

Companion: [the verification evidence plan](verification-evidence-plan.md) adds a browser or emulator verification stage on top of the check loop defined here.

## Decisions already made

- Parallel stages (`kind: parallel` with implementer, verifier, and test-writer roles) are removed, not kept alongside loops.
- The loop is a property of a stage, not a new stage type: any stage may carry a `check`.
- Objective checks (a command) run before model checks (a judge), and the judge only ever sees a green build.
- The judge is independent: a fresh session, read-only tools, and it sees only the diff, the task, and the plan.
- Retries and check rounds are separate budgets, and human answers never consume either.
- Describe-to-generate reuses the task draft architecture: a detached agent, a persisted draft row, live activity over the existing SSE bus, and nothing saved until the human presses Save.
- Cost stays out of the workflow list cards, matching the earlier decision to keep cost in the Technical tab and project settings.

## Phase 1 - Check loops replace parallel stages

This is the foundation and ships on its own, before any UI work that depends on it.

### 1a. Schema

File: `packages/server/src/workflow-schema.ts`.

Add an optional `check` to `StageDef`:

```yaml
check:
  command: npm test          # optional; runs in the worktree, output tail becomes the brief when red
  judge:                     # optional; model-based review, only runs when the command is green
    model: opus
    prompt: Verify the diff against the task and plan...
    maxTurns: 40
    timeoutMin: 20
  rounds: 3                  # 1-5, default 2; counts judge or command rejections only
  onExhausted: human         # fail | human | continue, default fail
```

Rules the normalizer enforces:

- A `check` needs at least one of `command` or `judge`.
- The judge's tools are the read-only set, and Edit and Write are stripped on save, the same rule the verifier had.
- `command` is capped at 200 characters and must be a single line.
- Remove `kind`, `roles`, `RoleDef`, `ParallelRole`, `PARALLEL_ROLES`, and `ROLE_DEFAULTS`.

Legacy conversion, so saved workflows and marketplace YAML that still say `parallel` load without hand edits:

- The implementer's fields become the stage's fields.
- The verifier becomes the judge, keeping its model and prompt.
- The test-writer's prompt is appended to the stage prompt as an "also write the tests" paragraph.
- `retry` becomes `check.rounds`, and `onExhausted` defaults to `fail`.

### 1b. Runner

File: `packages/server/src/services/runner.ts`.

After a stage attempt reports done, the runner enters the check loop:

1. If `command` is set, run it in the worktree with a timeout and capture the last 4 KB of output.
   Red output goes straight back to the worker as the revise brief, and no model call is spent.
2. If green and `judge` is set, start a fresh read-only session with the diff against the base branch, the task, the plan summary, and the stage summary.
   The judge ends with `FRIDAY_CHECK_RESULT {"verdict":"pass"|"fail","summary":"...","findings":[{"file","line","issue","expected"}]}`.
3. On fail, resume the worker's session with the findings verbatim, using the same resume path gates use today.
4. No-progress detection: if a round's findings match the previous round's after normalization, stop the loop and treat it as exhausted.
5. On exhaustion apply `onExhausted`:
   `fail` fails the run, `human` parks the run as a gate question showing the outstanding findings with the options "Accept as-is", "Give guidance", and "Stop", and `continue` moves on with a note.

State: each round is recorded on the run's stage state (`rounds[]` with verdict, findings, cost, and duration) so the Technical tab and the run strip can show what happened.

Removals: `runParallelStage`, `prepareParallelWorkspaces`, `mergeParallelWork`, `parallelBlock`, `parallelProtocolBlock`, the role-scoped intervention plumbing, and the parallel branch of the stage loop.
`gitops.mergeBranch` and the related conflict helpers stay if anything else uses them, otherwise they go too.

In-flight runs at upgrade time: a waiting run whose workflow snapshot contains a parallel stage is failed on boot with a clear note, using the same orphan-recovery path that already exists.

### 1c. Seeds, registry, and docs

- Rewrite `packages/server/seed-workflows/feature.yaml`, `bugfix.yaml`, and `refactor.yaml` to use checks.
  Feature: Plan with gate, Implement checked by the test command plus an opus judge with three rounds, Self-review, Sync with main.
  Bugfix: Reproduce, Fix checked by the reproduction test plus a judge, Sync with main.
  Refactor: the "Prove it unchanged" stage becomes a check on the Refactor stage whose command is the test suite.
- Delete the Feature (Parallel) seed.
- Bump the builtin migration key in `routes/workflows.ts` to v4 so builtin rows are rewritten on boot.
- Update `marketplace-registry/workflows/*.yaml`, `README.md`, and `docs/build-order.md`.

### 1d. Web

- `api.ts`: replace the parallel types with `CheckDef` and `RoundState`.
- `Workflows.tsx`: the pipeline chip gains a loop badge, for example "Implement ↻3 · judged by opus".
- `WorkflowEditor.tsx`: the roles section becomes a Check section with command, judge toggle, judge model, judge prompt, rounds, and the exhaustion policy.
- `RunStrip.tsx` and the Technical tab: show rounds with verdict and findings.
- `Composer.tsx`: drop the role picker for interventions.

### 1e. Tests

- Schema: check validation, legacy parallel conversion, YAML round trip.
- Runner: command red then green, judge fail then pass, no-progress stop, each exhaustion policy, and human gate resume from an exhausted check.
- Delete the parallel tests in `runs.test.ts`, `followup.fixConflicts.test.ts`, `followUpConflicts.test.ts`, `workflow-schema.test.ts`, `Composer.test.tsx`, `RunStrip.test.tsx`, and `WorkflowEditor.test.tsx`, replacing them with check equivalents.

### Exit criterion

A Feature run on this repository where the judge rejects round one and passes round two, with both rounds and their findings visible in the Technical tab.
A search for "parallel" across `packages/*/src` returns nothing.

## Phase 2 - Describe-to-generate

### 2a. Server

- New table `workflow_drafts` mirroring `task_drafts`: project, status, input, draft YAML, error, cost, creator, timestamps.
- New service `services/workflowDraft.ts` modeled on `services/improve.ts`, including the running-draft cap, cancel handles, and orphan recovery on boot.
- Routes: `POST /projects/:id/workflows/generate` returning 202 with the draft row, `GET /workflow-drafts/:id`, and `DELETE /workflow-drafts/:id`.
- Live activity reuses the existing `draft_event` SSE event with a `kind: 'workflow'` field.

The agent's brief contains:

- The schema, generated at request time from the constants in `workflow-schema.ts` so the documentation cannot drift from the validator.
- The seed workflows as worked examples.
- Project context: repositories, detected languages and test commands, and the names of existing workflows so it does not duplicate one.
- The rules it must respect: judges are read-only, checks need a command or a judge, at most twelve stages, and human gates only where the description asks for approval.
- Optional hint flags from the form: needs plan approval, read-only, no pull request.

The agent ends with `FRIDAY_WORKFLOW_DRAFT` carrying YAML.
The server runs it through `workflowFromYaml`.
If that throws, the server sends the error back for one repair turn before surfacing anything to the human.

### 2b. Web

- "New workflow" opens a chooser with three paths: Describe it, Start from a template, and Blank or import YAML.
- Describe panel: one textarea, hint chips, and a Generate button.
  While running it shows the agent's live activity, the same component the task form uses.
- Result preview: the pipeline chip strip plus a per-stage summary, with the actions Open in editor, Regenerate with notes, and Save.
  Regenerate sends the previous YAML and the notes as input.
- Template path: pick any builtin, project workflow, or marketplace entry and open a copy in the editor, reusing the import path.
- Drafts survive reloads because the row is on the server, exactly like task drafts.

### 2c. Tests

- Service: marker parsing, invalid YAML repair turn, cap on running drafts, cancel on delete.
- Web: chooser paths, generate flow with a fake SSE stream, regenerate carrying notes.

### Exit criterion

Typing "a docs workflow that drafts the change, waits for my review, then syncs with main" produces a valid workflow that saves without edits and runs a task end to end.

## Phase 3 - Editor revamp

- Two-pane layout: a vertical pipeline rail on the left with the same chips as the list page, drag to reorder, and an add button between stages; the selected stage's editor on the right.
- Progressive disclosure: a stage shows title, model, gate, check, and instructions.
  Id, retries, max turns, timeout, permissions, and tools move under Advanced.
- Stage id is derived from the title and only editable under Advanced.
- Capability presets replace the permission and tools pair: Read-only, Edit code, Plan only, and Custom.
- Typed Add stage menu: Plan with gate, Implement, Test, Review, Sync with main, and Custom, each prefilled from the seed prompts through a small `GET /workflows/stage-templates` endpoint.
- Live validation through `POST /workflows/validate`, debounced, with inline errors and a Save button that lists why it is disabled.
- Summary strip in the header: stage count, human gates, check rounds, and worst-case runtime from summed timeouts.
- YAML becomes a side drawer with two-way sync instead of a mode toggle.
- Unsaved-changes guard, Duplicate on the list card, and "used by N tasks" on the card.

### Exit criterion

A new user builds a three-stage workflow with a check from the typed menu without opening Advanced or the YAML drawer.

## Phase 4 - Later

- Improve an existing workflow with AI from a note, shown as a diff before applying.
- Per-stage "write the instructions for this stage".
- Prompt preview showing what the agent receives once Friday adds task context, memory, and protocols.
- Escalation ladder: round two bumps the worker's model or effort.

## Risks

- Judge cost: an opus judge per round on every stage adds up.
  Defaults keep the judge on one stage per builtin, and rounds default to two.
- Loops that never converge: the rounds cap and no-progress detection are both required, not either.
- Marketplace YAML in the wild still says parallel.
  The legacy conversion in the normalizer covers it, and the registry is updated in the same phase.
- Runs waiting on a parallel gate at upgrade time are failed with a note rather than migrated.

## Board tickets

Keep each description to a line or two and let Generate with AI expand it.
Foundations ship as their own tickets, never mixed with the feature that needs them.

| Order | Ticket | Workflow |
| --- | --- | --- |
| 1 | Add `check` to the workflow schema with legacy parallel conversion | Feature |
| 2 | Run check loops in the runner and remove parallel stages | Feature |
| 3 | Rewrite seed workflows and registry for checks, drop Feature (Parallel) | Feature |
| 4 | Show checks in the workflow list, editor, and run views | Feature |
| 5 | Workflow drafts table, service, and generate endpoint | Feature |
| 6 | New workflow chooser with Describe it and Start from a template | Feature |
| 7 | Two-pane editor with pipeline rail and progressive disclosure | Feature |
| 8 | Capability presets, typed Add stage menu, live validation | Feature |
| 9 | YAML drawer, summary strip, unsaved guard, list card extras | Feature |
