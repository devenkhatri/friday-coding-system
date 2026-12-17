import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { update } from '../../db.js';
import { chargeTurns } from '../usage.js';
import * as gitops from '../gitops.js';
import * as mcpService from '../mcp.js';
import * as worktreeGuard from '../worktreeGuard.js';
import { runClaude, killTree } from '../claude.js';
import { type WorkflowDef, type StageDef } from '../../workflow-schema.js';
import { RUNS_DIR } from '../../env.js';
import { nowIso, truncate, parseMarker, asRecord, str, errorMessage } from '../../util.js';
import { getRun, getStages, type Finding, type RoundState, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';
import { contextBlocks } from './prompts.js';
import { activeRuns } from './live.js';
import { resolveStage } from './rungs.js';

// ---------- checks ----------
//
// A stage with a `check` is not done when its agent says so: the check has to
// pass first. The command runs first and costs no tokens; the judge only ever
// sees a green build. A rejection goes back to the worker's own session as its
// next brief - the same resume path a human "request changes" takes - up to
// `rounds` times, after which the stage's onExhausted policy decides. Rounds
// are their own budget: they never touch the retry count, and a human resume
// starts them over.

export type CheckVerdict =
  | { verdict: 'pass' }
  // `key` is what no-progress detection compares between rounds: the same
  // findings twice means the worker is not converging, and another round would
  // only burn the budget. `findings` is empty for a command's own fail (it has
  // no structured findings, only output text) and is what stage.ts checks for
  // a repository name to retarget on a project-scope stage
  // (docs/product-tasks-plan.md, Phase 4b).
  // `decision` is the one thing a judge may raise that no fix round can clear:
  // a choice the task does not settle and that a person should make (which
  // behaviour to keep, whether a risky trade-off is acceptable, a scope
  // question). stage.ts asks the person the moment a round carries one,
  // whatever the round budget says, since spending more rounds on it would only
  // have the worker guess. Null for a command's own fail and for an ordinary
  // judge rejection, which the worker fixes on its own.
  | { verdict: 'fail'; brief: string; human: string; key: string; findings: Finding[]; decision: string | null }
  // The judge had the work in hand and ran out of room to finish - twice, the
  // second time with a bigger budget. Nothing was reviewed, and there is no
  // finding to hand back, so this goes straight to the stage's own policy
  // rather than pretending the check passed.
  | { verdict: 'inconclusive'; summary: string; human: string }
  | { verdict: 'error'; summary: string };

const CHECK_OUTPUT_TAIL = 4_000;
// What the second pass at an exhausted judge gets: half again as many turns and
// minutes. Enough to finish a verdict it was close to, not enough to turn a
// judge stuck in a loop into a long expensive one.
const JUDGE_RETRY_BUDGET = 1.5;
const JUDGE_DIFF_CHARS = 60_000;
const MAX_FINDINGS = 20;

// One shell line in the worktree, its output tail kept. Never throws: a command
// that cannot even start is an error verdict, not a crashed stage.
// Exported for baseline.ts, which runs this same command once before the
// stage's worker starts, on the untouched worktree, for a check.baseline
// stage (docs/workflow-simplification-plan.md, Phase 3).
export function runCheckCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number | null; output: string; timedOut: boolean; spawnError?: string }> {
  return new Promise(resolve => {
    let output = '';
    let timedOut = false;
    let settled = false;
    const finish = (r: { code: number | null; output: string; timedOut: boolean; spawnError?: string }) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, {
        cwd,
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, FORCE_COLOR: '0', CI: '1', ...extraEnv },
      });
    } catch (err) {
      finish({ code: null, output: '', timedOut: false, spawnError: errorMessage(err) });
      return;
    }
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-CHECK_OUTPUT_TAIL * 4);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, timeoutMs);
    child.on('error', err => {
      clearTimeout(timer);
      finish({ code: null, output: output.slice(-CHECK_OUTPUT_TAIL), timedOut, spawnError: err.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      finish({ code, output: output.slice(-CHECK_OUTPUT_TAIL), timedOut });
    });
  });
}

// A command that cannot apply to this repository at all is not a defect in
// the work: npm (and its family) says so with "Missing script: ..." (or the
// older "missing script:") when the workflow's check command names a script
// this repository's package.json never promised, and there is nothing to run
// in the first place when the worktree has no package.json - a differently
// scripted or non-Node repository, not a broken build. Either way a round
// spent here would only park a human on the workflow's own check command, not
// on anything this repository's worker did.
const MISSING_SCRIPT_RE = /missing script:\s*"?([^"\n]+?)"?\s*$/im;
const NPM_FAMILY_RE = /^\s*(npm|npx|pnpm|yarn)\b/;

const missingScriptName = (output: string): string | null => MISSING_SCRIPT_RE.exec(output)?.[1]?.trim() || null;

// Digits stripped, so a test run that only differs in its timings still reads
// as the same failure.
const commandKey = (output: string) =>
  output.slice(-1500).toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
// What a command run comes down to for a baseline comparison: whether it
// timed out, its exit code (meaningless once it timed out, so ignored then),
// and its normalized output. Two runs "match" when all three do.
type CommandRun = { code: number | null; output: string; timedOut: boolean };
const commandOutcomeText = (r: CommandRun, timeoutMin: number): string =>
  r.timedOut ? `timed out after ${timeoutMin} min` : `exited with code ${r.code}`;
const commandRunsMatch = (a: CommandRun, b: CommandRun): boolean =>
  a.timedOut === b.timedOut && (a.timedOut || a.code === b.code) && commandKey(a.output) === commandKey(b.output);

const findingsKey = (findings: Finding[], summary: string) =>
  findings.length
    ? findings
        .map(f => `${f.file}:${f.line ?? ''}:${f.issue.toLowerCase().replace(/\s+/g, ' ').trim()}`)
        .sort()
        .join('|')
    : summary.toLowerCase().replace(/\s+/g, ' ').trim();

// `projectScope` is true for a lead's own stage (docs/product-tasks-plan.md,
// Phase 4b): its findings may name a repository, and a finding that names one
// with a live child run under this task sends that repository's own block
// back around instead of re-briefing this stage. A repo-scope stage's check
// keeps today's plain wording, unchanged.
//
// `command` is the stage's own check command, or null for a judge-only check
// (docs/workflow-simplification-plan.md, Phase 1c): every seed workflow used
// to repeat "the command check has already run <command> ... do not re-run
// it" in its own judge prompt, so that sentence lives here now, and only
// appears when there was in fact a command that ran before the judge did.
function judgeProtocolBlock(projectScope: boolean, command: string | null): string {
  const repoField = projectScope ? ',"repo":"<repository name>"' : '';
  return [
    '## Protocol (mandatory)',
    'You are a judge, not a worker: never edit a file. Read the diff, run read-only checks if they help, and decide.',
    command
      ? `The command check has already run ${command} and it was green before you were started; do not re-run it.`
      : '',
    'END your final reply with a single line of raw JSON, no code fence:',
    'FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"one or two sentences on why the work is sound"}',
    'or, when the work has to go back:',
    `FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"one or two sentences","findings":[{"file":"src/x.ts","line":42,"issue":"what is wrong","expected":"what it should be"${repoField}}]}`,
    projectScope
      ? 'Report "fail" only for defects you are confident about, and list each one precisely: file, line, what is wrong, what it should be. Every finding is handed back verbatim as a brief: to the repository it names, when it names one this task is working in, or to you otherwise. Name the repository each finding is about with "repo", spelled exactly as it is named above; leave "repo" out only for a finding that is not about one repository in particular.'
      : 'Report "fail" only for defects you are confident about, and list each one precisely: file, line, what is wrong, what it should be. Your findings go straight back to the worker as its next brief.',
    'Findings are fixed by the worker without anyone being asked. If instead the work is blocked on a choice that the task does not settle and that a person should make - which of two behaviours to keep, whether a risky or irreversible trade-off is acceptable, whether something is in scope - add "decision":"the choice, in one or two plain sentences, with the options" to a "fail" result and Friday asks the person right away. Never use "decision" for anything the worker can simply fix, and leave it out entirely when there is no such choice.',
  ]
    .filter(Boolean)
    .join('\n');
}

// Exported for autopilot.ts, whose counter agent reads the same diff a judge
// does before it decides a gate or a check in a person's place.
export async function judgeDiffBlock(run: RunRow): Promise<string> {
  const { diff, untracked } = await gitops
    .workingDiffVsBase(run.worktree, run.base_branch ?? 'HEAD')
    .catch(() => ({ diff: '', untracked: [] as string[] }));
  const lines = ['## The diff against the base branch (working tree included)'];
  if (!diff.trim() && !untracked.length) lines.push('(no changes in the working tree)');
  if (diff.trim()) {
    lines.push(
      '```diff',
      diff.length > JUDGE_DIFF_CHARS
        ? diff.slice(0, JUDGE_DIFF_CHARS) + '\n... (truncated; run "git diff" yourself for the rest)'
        : diff,
      '```',
    );
  }
  if (untracked.length)
    lines.push(`New files not yet tracked by git (open them with Read): ${untracked.slice(0, 40).join(', ')}`);
  return lines.join('\n');
}

const normalizeFindings = (raw: unknown): Finding[] =>
  Array.isArray(raw)
    ? raw
        .slice(0, MAX_FINDINGS)
        .map(raw => {
          const f = asRecord(raw);
          const repo = str(f.repo).trim();
          return {
            file: truncate(str(f.file).trim(), 200),
            line: Number.isFinite(Number(f.line)) && f.line != null ? Number(f.line) : null,
            issue: truncate(str(f.issue).trim(), 500),
            expected: truncate(str(f.expected).trim(), 500),
            // Kept as text, unresolved: matching it against a real repository
            // with a live child run is retarget.ts's job, not the judge
            // protocol's (docs/product-tasks-plan.md, Phase 4b).
            repo: repo ? truncate(repo, 200) : null,
          };
        })
        .filter(f => f.issue)
    : [];

// Exported for retarget.ts, which briefs a repository's own agent with the
// same formatting a rejection briefs the worker with here.
export const findingsText = (findings: Finding[]) =>
  findings
    .map(
      f =>
        `- ${f.file}${f.line != null ? `:${f.line}` : ''}${f.file ? ' - ' : ''}${f.issue}${f.expected ? ` Expected: ${f.expected}` : ''}`,
    )
    .join('\n');

// A fresh, read-only session that sees the finished work and nothing of how the
// worker got there. Its process registers with the run's cancel handle so an
// abort reaches it too.
// `budget` scales the judge's own turn and time ceiling for a second pass at
// one that hit it. `exhausted` on the way out says which kind of failure this
// was: a judge that ran out of room, or one that never got going.
async function runJudge(
  runId: number,
  wf: WorkflowDef,
  stage: StageDef,
  round: number,
  workerSummary: string,
  budget = 1,
): Promise<{
  verdict: 'pass' | 'fail' | 'error';
  exhausted: boolean;
  summary: string;
  findings: Finding[];
  decision: string | null;
  costUsd: number;
}> {
  const run = getRun(runId)!;
  const judge = stage.check!.judge!;
  const maxTurns = Math.ceil(judge.maxTurns * budget);
  const timeoutMin = Math.ceil(judge.timeoutMin * budget);
  const prompt = [
    `You are Friday's independent judge for stage "${stage.title}" of workflow "${wf.name}". A worker agent has just reported this stage done; decide whether its work passes.`,
    // The judge reads the same documents the worker was handed, plus any its
    // own brief names, so it can check the work against the spec's sources.
    // It gets the team's standing memory the same as the worker did, but never
    // the lessons block: a lesson is a rule to apply while doing the work, and
    // the judge only ever reviews work already done and emits one verdict
    // marker (docs/workflow-speed-plan.md, Phase 4).
    ...contextBlocks(run, getStages(run), run.branch, stage.id, {
      texts: [stage.prompt, judge.prompt],
      skipLessons: true,
    }),
    `## What the worker was asked to do\n${stage.prompt}`,
    `## What the worker reports\n${workerSummary || '(no summary)'}`,
    await judgeDiffBlock(run),
    `## Your instructions\n${judge.prompt}`,
    judgeProtocolBlock(run.scope === 'project', stage.check!.command ?? null),
  ].join('\n\n');

  const handle = runClaude({
    cwd: run.worktree,
    prompt,
    outFile: path.join(RUNS_DIR, `run-${runId}-${stage.id}-judge-r${round}-${Date.now()}.jsonl`),
    // A judge that named no model of its own carries the stage's model, filled
    // in by the schema; when a rung governs the stage, that is the rung's model
    // instead (docs/workflow-simplification-plan.md, Phase 3).
    model: judge.model === stage.model ? resolveStage(stage, run.project_id).model : judge.model,
    permissionMode: 'default',
    allowedTools: judge.allowedTools,
    // A judge may read the project's connected tools (the issue the work is
    // for, say) but never writes anywhere.
    mcp: mcpService.forRun(run.project_id, { readOnly: true })?.mcp,
    // Read-only tools still include Bash, which can write; the guard is what
    // actually keeps a judge out of a neighbouring run's worktree.
    settingsFile: worktreeGuard.settingsFor(run.worktree),
    maxTurns,
    timeoutMs: timeoutMin * 60 * 1000,
    onEvent: e => emitRunEvent(run, { stage: stage.id, role: 'judge', ...e }),
  });
  const entry = activeRuns.get(runId);
  if (entry) entry.cancel = handle.cancel;
  const res = await handle.promise;
  if (entry) entry.cancel = null;
  const costUsd = res.costUsd ?? 0;
  if (costUsd) update('runs', runId, { cost_usd: (getRun(runId)!.cost_usd ?? 0) + costUsd });
  chargeTurns(runId, res.turns);

  const m = asRecord(parseMarker(res.resultText ?? '', 'FRIDAY_CHECK_RESULT'));
  if (m.verdict === 'pass' || m.verdict === 'fail') {
    return {
      verdict: m.verdict,
      exhausted: false,
      summary: truncate(str(m.summary).trim(), 800),
      findings: m.verdict === 'fail' ? normalizeFindings(m.findings) : [],
      decision: m.verdict === 'fail' && str(m.decision).trim() ? truncate(str(m.decision).trim(), 1_000) : null,
      costUsd,
    };
  }
  // terminalReason is the CLI's own machine-readable field, so it is the signal
  // to trust for "the ceiling stopped it" over any prose in `error`.
  const exhausted = res.timedOut === true || res.terminalReason === 'max_turns';
  const summary = exhausted
    ? `ran out of ${res.timedOut ? `time (${timeoutMin} min)` : `turns (${maxTurns})`} before reaching a verdict`
    : res.ok
      ? 'the judge gave no verdict'
      : truncate(res.error ?? 'the judge session failed', 300);
  return { verdict: 'error', exhausted, summary, findings: [], decision: null, costUsd };
}

// What runCommandCheck returns beyond CheckVerdict when the command never
// really applied to this repository. Kept out of CheckVerdict itself: runCheck
// absorbs it before it ever reaches a caller, so nothing downstream (the check
// loop in stage.ts, the exported verdict type) needs to know it exists.
type CommandOutcome = CheckVerdict | { verdict: 'skipped'; summary: string };

// check.baseline's own verdict: "same result as the baseline", not "green".
// Both outputs go in the brief and the human text either way, so a person
// (or the worker, on a fail) can see exactly what changed.
function baselineCommandOutcome(
  run: RunRow,
  stage: StageDef,
  command: string,
  rounds: number,
  round: number,
  record: (r: RoundState) => void,
  started_at: string,
  r: CommandRun,
  baseline: CommandRun,
): CheckVerdict {
  const nowOutcome = commandOutcomeText(r, stage.timeoutMin);
  const baseOutcome = commandOutcomeText(baseline, stage.timeoutMin);
  const outputs = [
    `Baseline output (tail):\n${truncate(baseline.output.trim(), 1_500)}`,
    `Current output (tail):\n${truncate(r.output.trim(), 1_500)}`,
  ].join('\n\n');

  if (commandRunsMatch(r, baseline)) {
    const summary = `"${command}" ${nowOutcome}, matching the baseline taken before this stage started`;
    record({ round, kind: 'command', verdict: 'pass', summary, started_at, finished_at: nowIso() });
    emitRunEvent(run, { type: 'check_result', stage: stage.id, kind: 'command', round, verdict: 'pass', summary });
    return { verdict: 'pass' };
  }

  const summary = `"${command}" no longer matches its baseline: baseline ${baseOutcome}, now ${nowOutcome}`;
  record({
    round,
    kind: 'command',
    verdict: 'fail',
    summary: truncate(`${summary}\n${outputs}`, 4_500),
    started_at,
    finished_at: nowIso(),
  });
  emitRunEvent(run, { type: 'check_result', stage: stage.id, kind: 'command', round, verdict: 'fail', summary });
  return {
    verdict: 'fail',
    key: commandKey(r.output || nowOutcome),
    human: `${summary}.\n\n${outputs}`,
    // A baseline mismatch is a build/test log, not a structured finding - see
    // runCommandCheck's own fail branch just below.
    findings: [],
    decision: null,
    brief: [
      `The "${stage.title}" stage's check command no longer matches its baseline (round ${round} of ${rounds}): ${summary}.`,
      outputs,
      'Fix the root cause so the command matches its baseline again, run it yourself to confirm, then end with FRIDAY_STAGE_RESULT.',
    ].join('\n\n'),
  };
}

// The command half of a round: nothing to run is an immediate pass.
async function runCommandCheck(
  run: RunRow,
  stage: StageDef,
  command: string,
  rounds: number,
  round: number,
  record: (r: RoundState) => void,
  stageEnv: Record<string, string>,
): Promise<CommandOutcome> {
  const started_at = nowIso();
  const skip = (summary: string, note: string): { verdict: 'skipped'; summary: string } => {
    record({
      round,
      kind: 'command',
      verdict: 'skipped',
      summary: truncate(summary, 2_000),
      started_at,
      finished_at: nowIso(),
    });
    emitRunEvent(run, { type: 'check_result', stage: stage.id, kind: 'command', round, verdict: 'skipped', summary });
    emitRunEvent(run, { type: 'note', text: `${summary}. ${note}` });
    return { verdict: 'skipped', summary };
  };
  emitRunEvent(run, { type: 'check_start', stage: stage.id, kind: 'command', round, command });

  // No package.json at all is a differently-shaped or non-Node repository, not
  // a broken build: an npm-family command was never going to have anywhere to
  // run, so decide that before even spawning it.
  if (NPM_FAMILY_RE.test(command) && !fs.existsSync(path.join(run.worktree, 'package.json'))) {
    return skip(
      `"${command}" assumes a package.json, but this repository has none`,
      `Add a package.json with the scripts this check runs, or edit the "${stage.title}" stage's check command for this repository.`,
    );
  }

  const r = await runCheckCommand(command, run.worktree, stage.timeoutMin * 60 * 1000, stageEnv);
  if (r.spawnError) {
    const summary = `the check command could not start: ${truncate(r.spawnError, 200)}`;
    record({ round, kind: 'command', verdict: 'error', summary, started_at, finished_at: nowIso() });
    emitRunEvent(run, { type: 'check_result', stage: stage.id, kind: 'command', round, verdict: 'error', summary });
    return { verdict: 'error', summary };
  }
  if (!r.timedOut && r.code !== 0) {
    const missing = missingScriptName(r.output);
    if (missing) {
      return skip(
        `"${command}" failed because the "${missing}" script is not defined`,
        `Add a "${missing}" script to this repository's package.json, or edit the "${stage.title}" stage's check command for this repository.`,
      );
    }
  }

  // check.baseline (docs/workflow-simplification-plan.md, Phase 3): the rule
  // is "same result as before the stage started", not "green" - a baseline
  // taken on a repository that was already red still has to match. Only a
  // stage that recorded one compares this way; everything above (spawn
  // errors, a command that never applied here) is unrelated to the baseline
  // and is decided the same way whether or not one was taken.
  const baseline = stage.check?.baseline ? getStages(run).find(s => s.id === stage.id)?.baseline_output : null;
  if (baseline) return baselineCommandOutcome(run, stage, command, rounds, round, record, started_at, r, baseline);

  if (r.timedOut || r.code !== 0) {
    const why = r.timedOut ? `timed out after ${stage.timeoutMin} min` : `exited with code ${r.code}`;
    const summary = `"${command}" ${why}`;
    record({
      round,
      kind: 'command',
      verdict: 'fail',
      summary: truncate(`${summary}\n${r.output}`, 4_500),
      started_at,
      finished_at: nowIso(),
    });
    emitRunEvent(run, { type: 'check_result', stage: stage.id, kind: 'command', round, verdict: 'fail', summary });
    return {
      verdict: 'fail',
      key: commandKey(r.output || why),
      human: `${summary}.\n${truncate(r.output.trim(), 1_500)}`,
      // A command's failure is a build/test log, not a structured finding, so
      // it never names a repository to retarget - it always briefs whichever
      // agent this stage's own worker is.
      findings: [],
      decision: null,
      brief: [
        `The "${stage.title}" stage's check command did not pass (round ${round} of ${rounds}): ${summary}.`,
        r.output.trim() ? `Output (tail):\n${r.output.trim()}` : '',
        'Fix the root cause, run the command again yourself to confirm it passes, then end with FRIDAY_STAGE_RESULT.',
      ]
        .filter(Boolean)
        .join('\n\n'),
    };
  }
  record({
    round,
    kind: 'command',
    verdict: 'pass',
    summary: `"${command}" passed`,
    started_at,
    finished_at: nowIso(),
  });
  emitRunEvent(run, {
    type: 'check_result',
    stage: stage.id,
    kind: 'command',
    round,
    verdict: 'pass',
    summary: `"${command}" passed`,
  });
  return { verdict: 'pass' };
}

// The judge half of a round.
async function runJudgeCheck(
  runId: number,
  run: RunRow,
  wf: WorkflowDef,
  stage: StageDef,
  rounds: number,
  round: number,
  workerSummary: string,
  record: (r: RoundState) => void,
): Promise<CheckVerdict> {
  const pass = async (budget?: number) => {
    const started_at = nowIso();
    const judgeModel = stage.check!.judge!.model;
    emitRunEvent(run, {
      type: 'check_start',
      stage: stage.id,
      kind: 'judge',
      round,
      // The same resolution runJudge itself does, so the timeline names the
      // model the judge actually runs on.
      model: judgeModel === stage.model ? resolveStage(stage, run.project_id).model : judgeModel,
    });
    const result = await runJudge(runId, wf, stage, round, workerSummary, budget);
    record({
      round,
      kind: 'judge',
      verdict: result.verdict,
      summary: result.summary,
      findings: result.findings.length ? result.findings : undefined,
      cost_usd: result.costUsd || undefined,
      started_at,
      finished_at: nowIso(),
    });
    emitRunEvent(run, {
      type: 'check_result',
      stage: stage.id,
      kind: 'judge',
      round,
      verdict: result.verdict,
      summary: result.summary,
    });
    return result;
  };
  let j = await pass();
  // A judge that hit its own ceiling was reviewing, not broken: it had a
  // verdict in it somewhere. Buy it the room to finish once - far cheaper
  // than the alternative, which used to be waving the stage through.
  if (j.verdict === 'error' && j.exhausted) {
    emitRunEvent(run, {
      type: 'note',
      text: `The "${stage.title}" judge ${j.summary}; giving it one more pass with half again the turns and time.`,
    });
    j = await pass(JUDGE_RETRY_BUDGET);
  }
  if (j.verdict === 'error') {
    // Out of room twice over is not an infrastructure hiccup to shrug off:
    // the work went unreviewed, and only the stage's own policy gets to say
    // what that is worth. A judge that never started is still a broken check.
    if (!j.exhausted) return { verdict: 'error', summary: j.summary };
    return {
      verdict: 'inconclusive',
      summary: `the judge ${j.summary}, twice`,
      human: `The "${stage.title}" stage was never reviewed: its judge ${j.summary}, twice - the second time with half again the turns and time. The work itself may be fine; nothing has checked it.`,
    };
  }
  if (j.verdict === 'fail') {
    const list = findingsText(j.findings);
    return {
      verdict: 'fail',
      key: findingsKey(j.findings, j.summary),
      human: [j.summary, list].filter(Boolean).join('\n'),
      findings: j.findings,
      decision: j.decision,
      brief: [
        `An independent judge reviewed your "${stage.title}" work and did not pass it (round ${round} of ${rounds}): ${j.summary}`,
        list ? `Findings:\n${list}` : '',
        'Fix the root cause of every finding, then end with FRIDAY_STAGE_RESULT.',
      ]
        .filter(Boolean)
        .join('\n\n'),
    };
  }
  return { verdict: 'pass' };
}

// One round: the command, then the judge, stopping at the first thing that
// does not pass. `record` appends the round to the stage's history.
export async function runCheck(
  runId: number,
  wf: WorkflowDef,
  stage: StageDef,
  round: number,
  workerSummary: string,
  record: (r: RoundState) => void,
  stageEnv: Record<string, string> = {},
): Promise<CheckVerdict> {
  const check = stage.check!;
  const run = getRun(runId)!;
  const rounds = check.rounds;

  if (check.command) {
    const v = await runCommandCheck(run, stage, check.command, rounds, round, record, stageEnv);
    // 'skipped' means the command never applied to this repository (no such
    // script, no package.json at all) - the round is on record and the human
    // has been told, but nothing about the work itself failed, so carry on to
    // the judge (or to done, with no judge) exactly as a pass would.
    if (v.verdict !== 'pass' && v.verdict !== 'skipped') return v;
  }

  if (check.judge) {
    const v = await runJudgeCheck(runId, run, wf, stage, rounds, round, workerSummary, record);
    if (v.verdict !== 'pass') return v;
  }

  return { verdict: 'pass' };
}
