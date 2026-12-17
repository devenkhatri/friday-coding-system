# Friday Workflow Registry

A community-run marketplace of workflows for [Friday AI Workplace](https://github.com/).
Friday instances point at this repo's raw URL and can browse, preview, and import everything listed in `index.json`.

## Using this registry in Friday

In Friday, open Settings > Marketplace and set the registry URL to this repo's raw base, for example:

```
https://raw.githubusercontent.com/<owner>/friday-workflows/main
```

## Publishing a workflow

1. Fork this repository.
2. Add your workflow YAML under `workflows/` (the format below).
3. Add an entry to `index.json`: `id`, `name`, `description`, `author`, `tags`, `version`, `file`.
4. Open a pull request.
Maintainers review for safety and quality before merging; a merged PR is live for every Friday instance immediately.

## Workflow format

A workflow is a pipeline of stages.
Each stage is one autonomous agent session with a role, a model, tool permissions, a gate, and a retry budget.

```yaml
name: My Workflow
description: One or two sentences on when to use this.
stages:
  - id: plan              # short lowercase id, unique in the workflow
    title: Plan           # shown on the board
    model: sonnet         # sonnet | haiku | opus
    permissionMode: default   # default (read-only-ish) | acceptEdits | plan
    allowedTools: [Read, Glob, Grep, Bash]
    gate: human           # human = pause for approval MCQ; auto = continue
    retry: 0              # failed-attempt retries (human answers never consume these)
    maxTurns: 40
    timeoutMin: 25
    prompt: |
      What the agent should do in this stage.
      Friday injects task context, memory, and the completion protocols automatically.
finalize:
  commit: true            # Friday commits after the run
  pr: auto                # auto = open a PR when the repo has a remote; skip = never
reflection:
  model: haiku            # extracts at most 3 memory lessons after the run; false to disable
```

## Review guidelines for maintainers

- Prompts must not instruct agents to push, merge, tag releases, or touch anything outside the worktree.
- Prompts must not exfiltrate code or secrets (no "upload", "send to", "post to" instructions).
- Stage models should default to cheap models; premium models need a stated reason.
- Descriptions must honestly state what the workflow does.
