import type { RepoRow, WorkflowRow, LabelRow } from '../../db/rows.js';
import { EFFORT_LEVELS, type RepoRole } from '@friday/shared';
import { truncate } from '../../util.js';
import * as repoContext from '../repoContext.js';
import { isRepoRole } from '../repos.js';
import { IMPROVE_MARKER, PRIORITIES, type Draft } from './types.js';

// What the task drafter is told, and the marker it answers in. Split out of
// index.ts because the prompt itself - the project, the product's
// repositories block (docs/product-tasks-plan.md, Phase 3c), the human's own
// draft, and the rules - is a large, self-contained thing to build; index.ts's
// job is what happens with the answer, not how it was asked for.

export type DraftRepo = Pick<RepoRow, 'id' | 'name' | 'role' | 'is_reference'>;

function optionLine(rows: { id: number; name: string; description?: string }[], defaultId?: number | null): string {
  if (!rows.length) return '  (none)';
  return rows
    .map(
      r =>
        `  ${r.id} - ${r.name}${r.id === defaultId ? ' (project default)' : ''}${r.description ? `: ${truncate(r.description, 160)}` : ''}`,
    )
    .join('\n');
}

// A one-line, plain-English gloss per role, so the block reads the way "The
// principle" in docs/product-tasks-plan.md asks for - "a layperson does not
// understand 'repository'. They understand 'product'" - rather than only to
// someone who already knows what "backend" or "library" implies.
const ROLE_BLURBS: Record<RepoRole, string> = {
  backend: 'the backend service - the API and data other repositories call into',
  web: 'the web application, used in a browser',
  mobile: 'the mobile app',
  library: 'a shared library other repositories use',
  infra: 'infrastructure and deployment, not a screen or a flow',
  other: 'not yet classified',
  video: 'the video workspace Friday keeps for this project, not part of the product',
};

function roleLine(role: string | null): string {
  return isRepoRole(role) ? `${role} - ${ROLE_BLURBS[role]}` : 'role not set';
}

const MAX_MANIFEST_CHARS_PER_REPO = 1_500;
const MAX_MANIFEST_CHARS_TOTAL = 6_000;

// "The product's repositories" (docs/product-tasks-plan.md, Phase 3c): every
// repository's role and, when a sync has written one, its interface manifest -
// what a sibling run would be told it offers - so the drafter can describe a
// change across the whole product instead of guessing from one repository's
// code. A single-repository project gets the same block, minus the sentence
// that has nothing to forbid there: with only one repository, naming it
// cannot be mistaken for deciding which repositories the change touches.
export function repositoriesBlock(repos: DraftRepo[]): string {
  if (!repos.length) return '';
  const headerOf = (r: DraftRepo) => `- ${r.name}: ${roleLine(r.role)}`;
  const manifestOf = (id: number) =>
    truncate(repoContext.getRow(id)?.manifest?.trim() ?? '', MAX_MANIFEST_CHARS_PER_REPO);

  const withManifests = repos.map(r => {
    const manifest = manifestOf(r.id);
    return manifest ? `${headerOf(r)}\n${manifest}` : headerOf(r);
  });
  let body = withManifests.join('\n\n');
  if (body.length > MAX_MANIFEST_CHARS_TOTAL) {
    // The manifest is the newer, cheaper-to-regenerate half of this block -
    // the same rule the sibling block a run reads applies (runner/siblingBlock.ts) -
    // so a tight budget drops every manifest first and keeps every repository's role.
    body = truncate(repos.map(headerOf).join('\n'), MAX_MANIFEST_CHARS_TOTAL);
  }

  const rules = ['Describe the change in product terms: screens, flows, data, and behaviour.'];
  if (repos.length > 1) {
    rules.push(
      "Never name a repository, a folder, or a file in the ticket's title or body - which repositories the change touches is Friday's job at run time, not yours.",
    );
  }
  return ["## The product's repositories", body, rules.join(' ')].join('\n\n');
}

export function improvePrompt(
  project: { name: string },
  draft: Draft,
  ctx: {
    repos: DraftRepo[];
    workflows: Pick<WorkflowRow, 'id' | 'name' | 'description'>[];
    labels: Pick<LabelRow, 'id' | 'name'>[];
    defaultWorkflowId: number | null;
  },
  // Set only on a Redraft: what the human found wrong with the version on
  // screen, in their own words. Distinct from the draft itself so a redraft
  // reads as "fix this" against the current draft rather than as a second,
  // conflicting description to reconcile.
  feedback?: string,
): string {
  return [
    "You are Friday's task editor. A human is drafting a ticket on the board; autonomous coding agents will execute it verbatim, with no chance to ask what was meant.",
    'Rewrite their draft into a ticket an agent can execute, and pick the routing fields that fit it.',
    '## Project',
    [
      `Name: ${project.name}`,
      `Repositories:\n${optionLine(ctx.repos)}`,
      `Workflows:\n${optionLine(ctx.workflows, ctx.defaultWorkflowId)}`,
      `Labels:\n${optionLine(ctx.labels)}`,
    ].join('\n'),
    repositoriesBlock(ctx.repos),
    "## The human's draft",
    [
      `Title: ${draft.title || '(empty)'}`,
      `Description: ${draft.description || '(empty)'}`,
      `Priority: ${draft.priority}`,
      `Workflow: ${draft.workflow_id ?? '(none picked)'}`,
      `Repositories: ${draft.repo_ids.length ? draft.repo_ids.join(', ') : '(none picked)'}`,
      `Labels: ${draft.label_ids.length ? draft.label_ids.join(', ') : '(none picked)'}`,
      `Effort level: ${draft.effort_level}`,
    ].join('\n'),
    feedback
      ? [
          '## Redraft this',
          feedback,
          'This is the reason for the redraft: apply it precisely, and keep the rest of the draft above as it stands unless the request implies otherwise.',
        ].join('\n\n')
      : '',
    '## Rules',
    [
      "- Keep the human's intent exactly. Sharpen and structure it; never widen the scope or invent requirements they did not imply.",
      '- Where the draft is genuinely silent on something an agent would need, write it as an open question in the description instead of deciding it yourself.',
      '- Title: one imperative line under 80 characters, no ticket numbers, no trailing period.',
      '- Description: markdown the agent reads as the spec. Cover context, what to build, acceptance criteria, and constraints. Keep it tight; a short draft does not need a long ticket.',
      `- priority: one of ${PRIORITIES.join(', ')}. Keep the human's choice unless the draft itself argues otherwise.`,
      "- workflow_id: an id from the list above. Keep the human's choice unless the draft clearly points at another one; when nothing was picked and nothing in the draft clearly fits one, use the project default marked above. null only when the project has no workflows at all.",
      '- label_ids: the subset of label ids above that genuinely apply; [] is a fine answer.',
      '- touches: which of these roles - backend, web, mobile, library, infra, other - this change\'s product surface reaches (see "The product\'s repositories" above for what applies here). Name only what genuinely changes, not every role the project has.',
      `- effort_level: one word, one of ${EFFORT_LEVELS.join(', ')} - how much thinking this ticket is worth. light is a copy change, a one-line fix, or anything whose whole shape is obvious from the words. standard is ordinary feature work in one place. deep is a change that spans subsystems, has a design to settle, or carries real risk of breaking something else.`,
      '- effort_reason: one line saying why that level, in plain words a person reading the ticket would accept. No more than one sentence.',
      '- The project folder is your working directory. A quick look at the repositories is welcome to ground the description in real files, but stay brief: a human is waiting on this ticket.',
    ].join('\n'),
    '## Output',
    `End your reply with a single line, raw JSON, no code fence: ${IMPROVE_MARKER} {"title":"...","description":"...","priority":"P2","workflow_id":null,"touches":[],"label_ids":[],"effort_level":"standard","effort_reason":"..."}`,
    'Every field is required. The description is one JSON string with escaped newlines.',
  ]
    .filter(Boolean)
    .join('\n\n');
}
