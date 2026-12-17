import fs from 'node:fs';
import path from 'node:path';
import { one, many, insert, update, run, parseJson } from '../db.js';
import type { WorkflowDraftRow, ProjectRow, RepoRow, WorkflowRow } from '../db/rows.js';
import { RUNS_DIR, SEED_WORKFLOWS_DIR, projectDir } from '../env.js';
import * as docs from './docs.js';
import { runClaude } from './claude.js';
import { runAs } from './builtinAgents.js';
import { getModels } from './models.js';
import * as repoContext from './repoContext.js';
import { bus, emitState } from '../sse.js';
import { asRecord, errorMessage, HttpError, nowIso, parseMarker, redactSecrets, str, truncate } from '../util.js';
import { log } from '../log.js';
import type { RunEvent } from '@friday/shared';
import {
  workflowFromYaml,
  workflowToYaml,
  normalizeWorkflow,
  TOOLS,
  PERMISSION_MODES,
  CHECK_EXHAUSTED,
  MAX_CHECK_ROUNDS,
  DEFAULT_CHECK_ROUNDS,
  EFFORT_VALUES,
  type WorkflowDef,
} from '../workflow-schema.js';

// "Describe it" on the new-workflow page. A human writes what the workflow
// should do in a sentence or three; an agent that knows the format, the
// builtins and this project drafts the whole workflow as YAML. The draft is a
// row the page watches - the agent runs detached and reports through the same
// bus task drafts use - and nothing lands as a workflow until the human presses
// Save, so a bad draft costs a click.
//
// The format the agent is taught is generated from the schema module's own
// constants, so the two cannot drift. A draft the normalizer rejects gets one
// repair turn with the exact error before the human sees anything.

const MARKER = 'FRIDAY_WORKFLOW_DRAFT';
const MAX_DESCRIPTION_CHARS = 4_000;
const MAX_NOTES_CHARS = 2_000;
const MAX_RUNNING = 3;
const EXAMPLE_SEEDS = ['feature.yaml', 'quick.yaml'];

export const HINTS = ['plan approval', 'read-only', 'verify in browser', 'no pull request'] as const;
export type Hint = (typeof HINTS)[number];

export interface DraftInput {
  description: string;
  hints: Hint[];
  // Regenerate: the draft being revised, and what to change about it.
  previous_yaml: string | null;
  notes: string | null;
}

type DraftRow = WorkflowDraftRow;

const lastEvents = new Map<number, RunEvent>();
const LIVE_EVENT_TYPES = ['init', 'tool', 'tool_error', 'text', 'result'];
const activeDrafts = new Map<number, () => void>();

const getDraft = (id: number): DraftRow | null => one<DraftRow>('SELECT * FROM workflow_drafts WHERE id = ?', id);

export function getDraftOrThrow(id: number): DraftRow {
  const row = getDraft(id);
  if (!row) throw new HttpError(404, 'draft not found');
  return row;
}

export interface PublicWorkflowDraft {
  id: number;
  project_id: number;
  status: 'running' | 'ready' | 'error';
  input: DraftInput | null;
  yaml: string | null;
  definition: WorkflowDef | null;
  error: string | null;
  cost_usd: number;
  created_at: string;
  updated_at: string;
  last_event: RunEvent | null;
}

export function publicDraft(row: DraftRow): PublicWorkflowDraft {
  return {
    id: row.id,
    project_id: row.project_id,
    status: row.status as 'running' | 'ready' | 'error',
    input: parseJson<DraftInput | null>(row.input, null),
    yaml: row.yaml,
    definition: parseJson<WorkflowDef | null>(row.definition, null),
    error: row.error,
    cost_usd: row.cost_usd,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_event: lastEvents.get(row.id) ?? null,
  };
}

export function deleteDraft(id: number): void {
  const row = getDraft(id);
  run('DELETE FROM workflow_drafts WHERE id = ?', id);
  activeDrafts.get(id)?.();
  activeDrafts.delete(id);
  lastEvents.delete(id);
  emitState({ project_id: row?.project_id });
}

function emitDraftEvent(draftId: number, projectId: number, event: Record<string, unknown>): void {
  const parsed = JSON.parse(redactSecrets(JSON.stringify({ ts: nowIso(), ...event }))) as RunEvent;
  if (LIVE_EVENT_TYPES.includes(parsed.type)) lastEvents.set(draftId, parsed);
  bus.emit('draft_event', { draft_id: draftId, project_id: projectId, kind: 'workflow', event: parsed });
}

function normalizeInput(raw: unknown): DraftInput {
  const r = asRecord(raw);
  const description = truncate(str(r.description).trim(), MAX_DESCRIPTION_CHARS);
  const hints = Array.isArray(r.hints)
    ? r.hints.map(h => str(h)).filter((h): h is Hint => (HINTS as readonly string[]).includes(h))
    : [];
  const previous = str(r.previous_yaml).trim();
  const notes = truncate(str(r.notes).trim(), MAX_NOTES_CHARS);
  return { description, hints, previous_yaml: previous || null, notes: notes || null };
}

// The format, spelled out from the same constants the normalizer enforces.
export function formatBlock(): string {
  const models = getModels()
    .map(m => m.value)
    .join(', ');
  return [
    '## The workflow format (YAML)',
    'A workflow is a list of stages run top to bottom; each stage is one agent session with its own instructions.',
    '```yaml',
    'name: <up to 60 characters>',
    'description: <one or two sentences on when to use this workflow>',
    'stages:            # 1 to 12',
    '  - id: <lowercase letters, digits and dashes; unique>',
    '    title: <short label shown on the board>',
    `    model: <one of: ${models}>`,
    `    permissionMode: <one of: ${PERMISSION_MODES.join(', ')}; "default" is read-only, "acceptEdits" lets the agent edit files>`,
    `    allowedTools: [<subset of: ${TOOLS.join(', ')}>]`,
    '    gate: <auto | agent | human; "human" pauses the run for a person\'s approval after this stage, "agent" has Friday\'s counter agent confirm the result before the next stage starts, "auto" runs straight on>',
    '    retry: <0-5; extra attempts when the agent itself reports failure>',
    '    maxTurns: <1-300>',
    '    timeoutMin: <1-120>',
    '    prompt: |',
    '      <the stage instructions; Friday adds task context, memory and protocols itself>',
    '    app: true            # optional; the stage needs the product running (Friday starts it from the worktree)',
    '    check:               # optional; what must pass before the stage counts as done',
    '      command: <one shell line, must exit 0, e.g. npm test>',
    '      judge:             # a fresh read-only session that passes or fails the finished work',
    `        model: <one of: ${models}>`,
    '        prompt: <what to look for>',
    `      rounds: <1-${MAX_CHECK_ROUNDS}; default ${DEFAULT_CHECK_ROUNDS}; a rejection goes back to the agent as its next brief>`,
    `      onExhausted: <${CHECK_EXHAUSTED.join(' | ')}>`,
    '      escalate:          # optional; from the second round on the worker comes back stronger',
    `        model: <one of: ${models}>`,
    `        effort: <one of: ${EFFORT_VALUES.join(', ')}>`,
    'finalize:',
    '  commit: <true | false>',
    '  pr: <auto | skip>',
    'reflection:',
    '  model: <a model, or set reflection: false>',
    '```',
  ].join('\n');
}

function examplesBlock(): string {
  const parts: string[] = [];
  for (const f of EXAMPLE_SEEDS) {
    const p = path.join(SEED_WORKFLOWS_DIR, f);
    if (fs.existsSync(p)) parts.push(`### ${f}\n\`\`\`yaml\n${fs.readFileSync(p, 'utf8').trim()}\n\`\`\``);
  }
  return parts.length ? `## Two of Friday's builtin workflows, as worked examples\n${parts.join('\n\n')}` : '';
}

const HINT_RULES: Record<Hint, string> = {
  'plan approval':
    'The human wants to approve a plan before any code changes: start with a read-only planning stage on a strong model whose gate is "human".',
  'read-only':
    'Nothing may be changed: every stage is permissionMode "default" with read-only tools, finalize.commit is false and finalize.pr is "skip".',
  'verify in browser':
    'Include a stage with app: true whose check command is "friday-e2e run --changed" (rounds 2, onExhausted human), prompting the agent to write a flow for the user-visible behaviour with Friday\'s flow helper under e2e/friday/ and attach the printed evidence items. The --changed matters: without it the stage replays every flow earlier tasks left in the repository, and the task\'s evidence stops being about the task.',
  'no pull request': 'finalize.pr is "skip".',
};

function describePrompt(
  project: { name: string },
  input: DraftInput,
  ctx: { repos: { name: string }[]; existing: string[]; tooling: string },
): string {
  const ask = input.previous_yaml
    ? [
        '## The draft to revise',
        '```yaml',
        input.previous_yaml,
        '```',
        '## What the human wants changed',
        input.notes ?? '(no notes)',
        input.description ? `## The original description\n${input.description}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    : `## What the human wants\n${input.description}`;
  return [
    "You are Friday's workflow designer. A human describes, in plain words, how they want a kind of task to be executed by autonomous coding agents; you write the workflow that does it.",
    `## Project\nName: ${project.name}\nRepositories: ${ctx.repos.map(r => r.name).join(', ') || '(none)'}\nWorkflows this project already has: ${ctx.existing.join(', ') || '(none)'}`,
    ask,
    input.hints.length
      ? `## Requirements the human ticked\n${input.hints.map(h => `- ${h}: ${HINT_RULES[h]}`).join('\n')}`
      : '',
    ctx.tooling
      ? `## What the repositories already ship for Claude Code\n${ctx.tooling}\nA stage may tell its agent to use one of these by name; do not reinvent what a skill or command already does.`
      : '',
    formatBlock(),
    examplesBlock(),
    '## Rules',
    [
      "- Keep the human's intent exactly; do not widen it. Few, well-instructed stages beat many thin ones.",
      '- Every stage prompt is written for an agent that has never seen the ticket: say what to do, what "done" looks like, and what not to touch.',
      '- A judge is read-only and must never be given Edit or Write. A check needs a command, a judge, or both.',
      '- Use a "human" gate only where the human clearly wants to approve something, an "agent" gate where they want a result confirmed without being asked themselves; every other gate is "auto".',
      '- Before naming a check command, look at the repositories briefly (package.json scripts, README) so the command is real; if you cannot tell, use a judge instead of guessing a command.',
      "- Pick a name that is not already in this project's list; make the description say when to use this workflow rather than what it contains.",
      '- Stay brief in your reasoning: a human is waiting on this.',
    ].join('\n'),
    '## Output',
    `End your reply with a single line, raw JSON, no code fence: ${MARKER} {"yaml":"<the whole workflow as one YAML document, newlines escaped>"}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

// Drafts are proposals; a name that collides with a saved workflow gets a
// suffix here rather than a refusal at Save.
function uniqueName(projectId: number, name: string): string {
  const taken = new Set(
    many<Pick<WorkflowRow, 'name'>>('SELECT name FROM workflows WHERE project_id = ?', projectId).map(w =>
      w.name.toLowerCase(),
    ),
  );
  if (!taken.has(name.toLowerCase())) return name;
  for (let n = 2; n < 50; n++) {
    const candidate = truncate(`${name} ${n}`, 60);
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return truncate(`${name} ${Date.now()}`, 60);
}

export function startDraft(projectId: number, userId: number | null, raw: unknown): PublicWorkflowDraft {
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId);
  if (!project) throw new HttpError(404, 'project not found');
  const input = normalizeInput(raw);
  if (!input.description && !input.previous_yaml) throw new HttpError(400, 'describe the workflow first');
  if (input.previous_yaml && !input.notes) throw new HttpError(400, 'say what should change about the draft');
  const running = one<{ c: number }>(
    `SELECT COUNT(*) c FROM workflow_drafts WHERE project_id = ? AND status = 'running'`,
    projectId,
  )!.c;
  if (running >= MAX_RUNNING)
    throw new HttpError(400, `${MAX_RUNNING} workflows are already being drafted; review one before starting another`);

  const now = nowIso();
  const id = insert('workflow_drafts', {
    project_id: projectId,
    status: 'running',
    input: JSON.stringify(input),
    yaml: null,
    definition: null,
    error: null,
    cost_usd: 0,
    created_by: userId,
    created_at: now,
    updated_at: now,
  });
  emitState({ project_id: projectId });
  runDraft(id, project, input).catch(err => failDraft(id, errorMessage(err)));
  return publicDraft(getDraft(id)!);
}

async function runDraft(id: number, project: ProjectRow, input: DraftInput): Promise<void> {
  const projectId = project.id;
  const cwd = projectDir(project);
  const repos = many<Pick<RepoRow, 'name'>>('SELECT name FROM repos WHERE project_id = ? ORDER BY id', projectId);
  const existing = many<Pick<WorkflowRow, 'name'>>(
    'SELECT name FROM workflows WHERE project_id = ? ORDER BY name',
    projectId,
  ).map(w => w.name);

  // Documents the description or the notes name with @doc:<slug>. References the
  // human writes inside a stage prompt are not resolved here; they resolve on
  // every run, which is the point of putting one in a workflow.
  const docsSection = docs.promptSection(
    docs.stage(
      docs.resolve(projectId, [input.description, input.notes]),
      path.join(RUNS_DIR, `workflow-draft-${id}-files`, 'docs'),
    ),
  );
  let prompt = [
    describePrompt(project, input, { repos, existing, tooling: repoContext.toolingForPrompt(projectId) }),
    docsSection,
  ]
    .filter(Boolean)
    .join('\n\n');
  let resume: string | null = null;
  let cost = 0;
  let def: WorkflowDef | null = null;
  let lastError = '';
  // One drafting turn, then at most one repair turn on a validation error.
  const agent = runAs('workflow_designer');
  for (let attempt = 0; attempt < 2 && !def; attempt++) {
    const handle = runClaude({
      cwd: fs.existsSync(cwd) ? cwd : process.cwd(),
      outFile: path.join(RUNS_DIR, `workflow-draft-${id}.jsonl`),
      prompt,
      resume,
      model: agent.model,
      effort: agent.effort,
      permissionMode: 'default',
      allowedTools: ['Read', 'Glob', 'Grep'],
      maxTurns: 12,
      timeoutMs: 4 * 60 * 1000,
      onEvent: e => emitDraftEvent(id, projectId, e),
    });
    activeDrafts.set(id, handle.cancel);
    const res = await handle.promise;
    activeDrafts.delete(id);
    cost += res.costUsd ?? 0;
    if (!getDraft(id)) {
      lastEvents.delete(id);
      return;
    }
    if (!res.ok) return failDraft(id, `the designer failed: ${truncate(res.error ?? 'unknown failure', 300)}`, cost);

    const parsed = parseMarker(res.resultText, MARKER) as { yaml?: unknown } | null;
    const yaml = (typeof parsed?.yaml === 'string' ? parsed.yaml : '').trim();
    if (!yaml) {
      lastError = 'no workflow came back';
    } else {
      try {
        def = workflowFromYaml(yaml);
      } catch (err) {
        lastError = errorMessage(err);
      }
    }
    if (!def) {
      resume = res.sessionId ?? null;
      prompt = `Your workflow was rejected: ${lastError}. Fix exactly that and end again with the ${MARKER} line carrying the whole YAML document.`;
      if (!resume) break;
    }
  }
  if (!def)
    return failDraft(id, `the draft did not validate: ${truncate(lastError || 'no workflow came back', 300)}`, cost);

  const named = normalizeWorkflow({ ...def, name: uniqueName(projectId, def.name) });
  lastEvents.delete(id);
  update('workflow_drafts', id, {
    status: 'ready',
    yaml: workflowToYaml(named),
    definition: JSON.stringify(named),
    cost_usd: cost,
    updated_at: nowIso(),
  });
  emitState({ project_id: projectId });
}

function failDraft(id: number, message: string, cost = 0): void {
  activeDrafts.delete(id);
  const row = getDraft(id);
  if (!row) return;
  lastEvents.delete(id);
  update('workflow_drafts', id, {
    status: 'error',
    error: truncate(message, 500),
    cost_usd: cost,
    updated_at: nowIso(),
  });
  emitState({ project_id: row.project_id });
}

export function recoverOrphanDrafts(): void {
  const orphans = many<DraftRow>(`SELECT id FROM workflow_drafts WHERE status = 'running'`);
  for (const d of orphans)
    update('workflow_drafts', d.id, {
      status: 'error',
      error: 'interrupted by a server restart',
      updated_at: nowIso(),
    });
  if (orphans.length) log.info(`Recovered ${orphans.length} interrupted workflow draft(s) from a previous session.`);
}

// "Write with AI" on one stage of the editor. The human says in a line what
// the stage should do; a designer that sees the whole workflow, the stage's
// settings and any instructions already there writes the instructions for it.
// One turn, answered in place: the editor waits, and nothing is saved until
// the human saves the workflow.
const STAGE_MARKER = 'FRIDAY_STAGE_PROMPT';
const MAX_STAGE_NOTE_CHARS = 2_000;
const MAX_STAGE_WRITERS = 3;
let stageWriters = 0;

export interface StageWriteInput {
  note: string;
  stage: {
    id?: string;
    title?: string;
    model?: string;
    permissionMode?: string;
    allowedTools?: string[];
    gate?: string;
    app?: boolean;
    check?: unknown;
    prompt?: string;
  };
  workflow: unknown;
}

function stageWritePrompt(
  project: { name: string },
  input: StageWriteInput,
  repos: { name: string }[],
  tooling: string,
): string {
  const s = input.stage;
  let workflowText = '';
  try {
    workflowText = workflowToYaml(normalizeWorkflow(input.workflow));
  } catch {
    workflowText = JSON.stringify(input.workflow, null, 2);
  }
  const settings = [
    `Title: ${s.title || '(untitled)'}`,
    `Id: ${s.id || '(none yet)'}`,
    `Model: ${s.model ?? 'sonnet'}`,
    `Permissions: ${s.permissionMode ?? 'acceptEdits'} with tools ${(s.allowedTools ?? []).join(', ') || '(none)'}`,
    `Gate: ${s.gate === 'human' ? 'a human approves the result before the next stage' : s.gate === 'agent' ? "Friday's counter agent confirms the result before the next stage" : 'runs on to the next stage'}`,
    s.app ? 'The product is running while this stage works (FRIDAY_APP_URL or a device is in the environment).' : '',
    s.check
      ? `Check before the stage counts as done: ${JSON.stringify(s.check)}`
      : 'No check: the stage is done when its agent says so.',
  ]
    .filter(Boolean)
    .join('\n');
  return [
    "You are Friday's workflow designer, writing the instructions for one stage of a workflow. A stage is one autonomous agent session; Friday itself adds the task, the repository rules, memory, earlier stages' summaries and the completion protocol around your text, so write only what this stage should do.",
    `## Project\nName: ${project.name}\nRepositories: ${repos.map(r => r.name).join(', ') || '(none)'}`,
    `## The whole workflow, for context\n\`\`\`yaml\n${workflowText}\n\`\`\``,
    `## The stage to write for\n${settings}`,
    s.prompt?.trim() ? `## Its current instructions, to revise\n${s.prompt.trim()}` : '',
    tooling
      ? `## What the repositories already ship for Claude Code\n${tooling}\nThe instructions may tell the agent to use one of these by name.`
      : '',
    `## What the human wants this stage to do\n${input.note}`,
    '## Rules',
    [
      '- Write for an agent that has never seen the ticket: what to do, in what order, what "done" looks like, and what not to touch.',
      "- Respect the stage's permissions: a read-only stage must not be told to edit files; a stage with a check should be told what the check will look for.",
      '- Plain prose or short lists, 60 to 250 words unless the human asks for more. No headings, no restating the task, memory or protocols.',
      "- If the current instructions exist, keep what still fits the human's note and change the rest.",
      '- Look at the repositories briefly only if a command or a path in the instructions has to be real.',
      '- Stay brief in your reasoning: a human is waiting on this.',
    ].join('\n'),
    `## Output\nEnd your reply with a single line, raw JSON, no code fence: ${STAGE_MARKER} {"prompt":"<the instructions, newlines escaped>"}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function writeStagePrompt(projectId: number, raw: unknown): Promise<{ prompt: string; cost_usd: number }> {
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId);
  if (!project) throw new HttpError(404, 'project not found');
  const r = asRecord(raw);
  const note = truncate(str(r.note).trim(), MAX_STAGE_NOTE_CHARS);
  if (!note) throw new HttpError(400, 'say what the stage should do first');
  const input: StageWriteInput = {
    note,
    stage: r.stage && typeof r.stage === 'object' ? r.stage : {},
    workflow: r.workflow ?? {},
  };
  if (stageWriters >= MAX_STAGE_WRITERS)
    throw new HttpError(400, `${MAX_STAGE_WRITERS} stages are already being written; wait for one to come back`);

  const cwd = projectDir(project);
  const repos = many<Pick<RepoRow, 'name'>>('SELECT name FROM repos WHERE project_id = ? ORDER BY id', projectId);
  const docsSection = docs.promptSection(
    docs.stage(docs.resolve(projectId, [note]), path.join(RUNS_DIR, `stage-write-${projectId}-files`, 'docs')),
  );
  stageWriters++;
  try {
    const agent = runAs('stage_writer');
    const handle = runClaude({
      cwd: fs.existsSync(cwd) ? cwd : process.cwd(),
      outFile: path.join(RUNS_DIR, `stage-write-${projectId}-${Date.now()}.jsonl`),
      prompt: [stageWritePrompt(project, input, repos, repoContext.toolingForPrompt(projectId)), docsSection]
        .filter(Boolean)
        .join('\n\n'),
      resume: null,
      model: agent.model,
      effort: agent.effort,
      permissionMode: 'default',
      allowedTools: ['Read', 'Glob', 'Grep'],
      maxTurns: 8,
      timeoutMs: 3 * 60 * 1000,
    });
    const res = await handle.promise;
    if (!res.ok) throw new HttpError(502, `the designer failed: ${truncate(res.error ?? 'unknown failure', 300)}`);
    const parsed = parseMarker(res.resultText, STAGE_MARKER) as { prompt?: unknown } | null;
    const prompt = (typeof parsed?.prompt === 'string' ? parsed.prompt : '').trim();
    if (!prompt) throw new HttpError(502, 'the designer did not come back with instructions');
    return { prompt, cost_usd: res.costUsd ?? 0 };
  } finally {
    stageWriters--;
  }
}
