import { getSetting, setSetting, parseJson } from '../db.js';
import { EFFORT_VALUES } from '../workflow-schema.js';
import { asRecord, HttpError, str } from '../util.js';
import { isValidModelId } from './models.js';
import type { AgentChoice, BuiltinAgent, BuiltinAgentKey } from '@friday/shared';

// Friday's built-in agents: every AI call that is not a workflow stage, a chat
// or a whiteboard session. Those three pick their model where they are set up
// (the workflow definition, the chat header, the whiteboard's own controls);
// everything else used to be a model name written into the service that made
// the call. This is the one place those choices live now. Each agent has a
// default, an admin can override it in Settings > Built-in agents, and the
// service asks runAs() at call time, so a change applies to the next call
// without a restart.
//
// Stored as one JSON setting keyed by agent, holding only the agents an admin
// has touched; an untouched agent follows its default, so a default that moves
// with a release moves for everyone who never chose otherwise.

const SETTING_KEY = 'builtin_agents';

// An agent's model may also live in a bare setting of its own from before it
// joined this list (the voice assistant's talk and query models); that row is
// still honoured when nothing newer has been chosen, and cleared by a reset.
interface Spec extends Omit<BuiltinAgent, 'choice'> {
  legacy?: string;
}

export const BUILTIN_AGENTS: readonly Spec[] = [
  {
    key: 'assistant_talk',
    label: 'Voice assistant, talking',
    description:
      'The pass that answers you out loud on every spoken turn, in its own warm process. The Messages API fast path uses the same choice.',
    defaults: { model: 'haiku', effort: 'low' },
    legacy: 'assistant_talk_model',
  },
  {
    key: 'assistant_query',
    label: 'Voice assistant, lookups',
    description: 'The pass that finishes a spoken turn after it looked something up, in a second warm process.',
    defaults: { model: 'sonnet', effort: 'low' },
    legacy: 'assistant_query_model',
  },
  {
    key: 'habits',
    label: 'Assistant habits',
    description: 'Turns the corrections you give the assistant into lessons it keeps.',
    defaults: { model: 'haiku', effort: '' },
  },
  {
    key: 'task_draft',
    label: 'Task drafting',
    description: 'Improve with AI, and the drafts written from a brief on the board or by voice.',
    defaults: { model: 'sonnet', effort: '' },
  },
  {
    key: 'discussion',
    label: 'Task discussion',
    description: "Answers a question put to @friday in a task's discussion.",
    defaults: { model: 'sonnet', effort: '' },
  },
  {
    key: 'fold',
    label: 'Folding updates',
    description: "Rewrites a task's description to take in the updates posted against it.",
    defaults: { model: 'sonnet', effort: '' },
  },
  {
    key: 'workflow_designer',
    label: 'Workflow designer',
    description: 'Drafts a whole workflow from a description.',
    defaults: { model: 'sonnet', effort: '' },
  },
  {
    key: 'stage_writer',
    label: 'Stage instructions',
    description: 'Writes the instructions for one stage from a short brief in the workflow editor.',
    defaults: { model: 'sonnet', effort: '' },
  },
  {
    key: 'memory_entry',
    label: 'Memory notes',
    description: 'Refines a note typed into memory into a lesson agents can use.',
    defaults: { model: 'haiku', effort: '' },
  },
  {
    key: 'memory_optimizer',
    label: 'Memory optimizer',
    description: 'Rereads a memory tier and rewrites it without duplicates and stale one-offs.',
    defaults: { model: 'sonnet', effort: '' },
  },
  {
    key: 'repo_digest',
    label: 'Repository digest',
    description: 'Reads a repository on Refresh repo memory and writes the memory file that describes it.',
    defaults: { model: 'sonnet', effort: '' },
  },
  {
    key: 'repo_roles',
    label: 'Repository roles',
    description:
      "Proposes what part of the product a repository is, and which repositories it consumes, on its first sync. A person confirms or corrects it in the project's Repositories settings.",
    defaults: { model: 'haiku', effort: 'low' },
  },
  {
    key: 'repo_manifest',
    label: 'Repository interface manifest',
    description:
      'Reads a repository on Refresh repo memory and writes the list of routes it serves, the API calls it makes, or the surface it exports, so a run on one repository knows what its siblings offer.',
    defaults: { model: 'sonnet', effort: 'low' },
  },
  {
    key: 'code_map',
    label: 'Code map',
    description:
      "Writes and refreshes a repository's docs/map/ folder: the index and area files every stage agent reads instead of exploring the tree. Runs inside a PR for the files its changes made stale, on the base branch after a merge, and from the Repositories tab.",
    defaults: { model: 'sonnet', effort: 'low' },
  },
  {
    key: 'verification_discovery',
    label: 'Verification discovery',
    description:
      "Works out how to start a project's product in a scratch instance, keep it off real data, and sign in, the first time a verification stage needs it. It reads the repository and never changes it; Friday test-starts what it proposes before saving it.",
    defaults: { model: 'sonnet', effort: 'medium' },
  },
  {
    key: 'merge_all',
    label: 'Merge-all conflicts',
    description: 'Resolves the conflicts Merge all hits when it brings a branch up to date.',
    defaults: { model: 'sonnet', effort: '' },
  },
  {
    key: 'mcp_discovery',
    label: 'Tool discovery',
    description: 'Lists what a connected MCP server offers when it is first set up.',
    defaults: { model: 'haiku', effort: '' },
  },
  {
    key: 'postmortem',
    label: 'Run post-mortems',
    description: "Draws lessons from a failed run's incidents when its workflow sets no reflection model of its own.",
    defaults: { model: 'haiku', effort: '' },
  },
  {
    key: 'counter_gate',
    label: 'Autopilot decisions',
    description:
      "Decides in a person's place on a task running on Autopilot, and on any stage whose gate is set to Friday: approves or sends back a stage's result, answers an agent's question, and steers a check that did not pass. It parks the run for a person when it cannot decide safely.",
    defaults: { model: 'opus', effort: 'medium' },
  },
  {
    key: 'counter_merge',
    label: 'Auto-merge decisions',
    description:
      "Decides whether a finished task's pull request is merged when Auto-merge is on for the project. It reads the diff, the evidence and the judge verdicts, then merges or leaves the task in Review for a person with its reasoning. It never edits anything.",
    defaults: { model: 'opus', effort: 'medium' },
  },
  {
    key: 'handoff',
    label: 'Task handoffs',
    description:
      "Summarises a finished task of a feature for the tasks that come after it, from its stage summaries, diff stat and decisions, and appends it to the feature's plan document.",
    defaults: { model: 'haiku', effort: 'low' },
  },
  {
    key: 'counter_proposals',
    label: 'Autopilot proposed tasks',
    description:
      'Decides the tasks a stage proposed on a feature Autopilot drives: accepts a new one, rejects one that is out of scope or unnecessary, or folds a duplicate into the task that already covers it as a comment. It leaves a proposal for a person when the feature already holds as many tasks as it may.',
    defaults: { model: 'sonnet', effort: 'low' },
  },
  {
    key: 'assistant_operate',
    label: 'Voice assistant, operating the computer',
    description:
      'Carries out a goal on this machine with the computer tools: reads the screen, clicks, types, opens apps and files, and reports what it did.',
    defaults: { model: 'sonnet', effort: 'medium' },
  },
  {
    key: 'assistant_operate_deep',
    label: 'Voice assistant, operating (second attempt)',
    description: "The second attempt at a goal the first operator failed, with the first attempt's summary in hand.",
    defaults: { model: 'opus', effort: 'high' },
  },
  {
    key: 'memory_former',
    label: 'Assistant memory formation',
    description:
      'After a session or a job, decides what is worth remembering about the person and their machine, and writes it as a memory.',
    defaults: { model: 'haiku', effort: 'low' },
  },
  {
    key: 'skill_learner',
    label: 'Skill learning',
    description:
      'After a job, turns a successful procedure into a reusable skill, or proposes a revision to one that was used.',
    defaults: { model: 'sonnet', effort: 'medium' },
  },
];

function spec(key: BuiltinAgentKey): Spec {
  return BUILTIN_AGENTS.find(a => a.key === key)!;
}

function stored(): Record<string, unknown> {
  return asRecord(parseJson<unknown>(getSetting(SETTING_KEY), null));
}

// A stored choice that no longer passes the rules (a hand-edited row, an
// effort the CLI does not take) falls back to the default rather than reaching
// a call site: an agent must always have something to run as.
function resolve(agent: Spec, raw: unknown): AgentChoice {
  const r = asRecord(raw);
  let model = str(r.model).trim();
  if (!model && agent.legacy) model = (getSetting(agent.legacy) ?? '').trim();
  if (!model || !isValidModelId(model)) return { ...agent.defaults };
  const effort = str(r.effort).trim();
  return { model, effort: EFFORT_VALUES.includes(effort) ? effort : '' };
}

// What a call site hands runClaude: the model, and the effort - '' when the
// CLI should use its own default, which runClaude already reads as "no flag".
export function runAs(key: BuiltinAgentKey): AgentChoice {
  return resolve(spec(key), stored()[key]);
}

export function listBuiltinAgents(): BuiltinAgent[] {
  const all = stored();
  return BUILTIN_AGENTS.map(({ key, label, description, defaults }) => ({
    key,
    label,
    description,
    defaults: { ...defaults },
    choice: resolve(spec(key), all[key]),
  }));
}

// Merges the choices sent (keyed by agent) into what is stored; an agent not
// mentioned keeps whatever it had. Each choice is checked before anything is
// written, so a refused save stores nothing at all.
export function saveBuiltinAgents(input: unknown): BuiltinAgent[] {
  const next = { ...stored() };
  for (const [key, raw] of Object.entries(asRecord(input))) {
    const agent = BUILTIN_AGENTS.find(a => a.key === key);
    if (!agent) throw new HttpError(400, `"${key}" is not a built-in agent`);
    const r = asRecord(raw);
    const model = str(r.model).trim();
    if (!model || !isValidModelId(model))
      throw new HttpError(400, `${agent.label}: "${model}" is not a valid model id or alias`);
    const effort = str(r.effort).trim();
    if (effort && !EFFORT_VALUES.includes(effort))
      throw new HttpError(
        400,
        `${agent.label}: effort must be one of ${EFFORT_VALUES.join(', ')}, or empty for the CLI's own default`,
      );
    next[key] = { model, effort };
  }
  setSetting(SETTING_KEY, JSON.stringify(next));
  return listBuiltinAgents();
}

export function resetBuiltinAgents(): BuiltinAgent[] {
  setSetting(SETTING_KEY, '{}');
  // A reset means every agent is back on its default, the legacy rows included.
  for (const agent of BUILTIN_AGENTS) if (agent.legacy) setSetting(agent.legacy, '');
  return listBuiltinAgents();
}
