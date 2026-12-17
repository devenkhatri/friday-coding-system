import path from 'node:path';
import type { RepoRole } from '@friday/shared';
import { many, update } from '../../db.js';
import type { ProjectRow, RepoRow } from '../../db/rows.js';
import { RUNS_DIR } from '../../env.js';
import { asRecord, parseMarker, truncate } from '../../util.js';
import { runClaude } from '../claude.js';
import { runAs } from '../builtinAgents.js';
import { isRepoRole } from '../repos.js';

// Role inference (docs/product-tasks-plan.md, Phase 1b): a read-only pass over
// a repository nobody has classified yet, from its package manifests,
// framework markers and existing HTTP client code, so a person only has to
// confirm or correct a guess rather than fill in a blank field. Proposed,
// never confirmed: syncRepo() writes the result with role_source 'proposed'
// and never asks again once a role - any role, proposed or set - is on the row.

const ROLE_MARKER = 'FRIDAY_REPO_ROLE';

function rolePrompt(repo: RepoRow, siblings: { name: string; path: string }[]): string {
  return [
    "You are reading a repository to tell Friday what part of a multi-repository product it is, so a run working on a sibling repository can be told what this one offers without reading this repository's own code.",
    `## The repository\n${repo.name}, checked out at ${repo.path}.`,
    siblings.length
      ? `## The project's other repositories\n${siblings.map(s => `- ${s.name} (${s.path})`).join('\n')}`
      : "## The project's other repositories\nNone: this is the only repository in the project.",
    '## What to look for',
    [
      '- Package manifests (package.json, pyproject.toml, go.mod, Gemfile, pubspec.yaml, and the like) and what they declare: dependencies, scripts, the shape of the app or library.',
      '- Framework markers: react-native or expo for a mobile app; next, vite or create-react-app for a web app; express, fastify, nest, django, rails or spring for a backend; terraform, Dockerfiles or Kubernetes manifests for infrastructure.',
      '- Existing HTTP client code (fetch, axios, a generated GraphQL client, and the like) that calls one of the other repositories listed above.',
    ].join('\n'),
    '## Answer',
    [
      '- role: exactly one of backend, web, mobile, library, infra, other.',
      '- consumes: the names of the other repositories listed above that this one calls into over HTTP or another API, exactly as spelled above. Empty if none, or if unsure.',
    ].join('\n'),
    `## Output\nEnd your reply with a single line, raw JSON, no code fence: ${ROLE_MARKER} {"role":"<role>","consumes":["<name>", ...]}`,
  ].join('\n\n');
}

export interface RoleProposal {
  role: RepoRole;
  consumes: number[];
  cost: number;
}

export async function inferRole(project: ProjectRow, repo: RepoRow): Promise<RoleProposal> {
  const siblings = many<Pick<RepoRow, 'id' | 'name' | 'path'>>(
    'SELECT id, name, path FROM repos WHERE project_id = ? AND id != ? ORDER BY name',
    project.id,
    repo.id,
  );
  const agent = runAs('repo_roles');
  const handle = runClaude({
    cwd: repo.path,
    outFile: path.join(RUNS_DIR, `repo-roles-${repo.id}-${Date.now()}.jsonl`),
    prompt: rolePrompt(repo, siblings),
    resume: null,
    model: agent.model,
    effort: agent.effort,
    permissionMode: 'default',
    allowedTools: ['Read', 'Glob', 'Grep'],
    maxTurns: 10,
    timeoutMs: 4 * 60 * 1000,
  });
  const res = await handle.promise;
  if (!res.ok) throw new Error(`the role guess failed: ${truncate(res.error ?? 'unknown failure', 300)}`);
  const parsed = asRecord(parseMarker(res.resultText, ROLE_MARKER));
  if (!isRepoRole(parsed.role)) throw new Error('the role guess came back without a valid role');
  const names = Array.isArray(parsed.consumes) ? parsed.consumes.filter((n): n is string => typeof n === 'string') : [];
  const byName = new Map(siblings.map(s => [s.name, s.id]));
  const consumes = [...new Set(names.map(n => byName.get(n)).filter((id): id is number => id != null))];
  return { role: parsed.role, consumes, cost: res.costUsd ?? 0 };
}

// Writes a proposal as a guess, not a decision: role_source stays 'proposed'
// so the Repositories tab can show "Friday's guess" until a person saves it
// (which goes through services/repos.ts's setRepoRole instead, and marks it
// 'set').
export function applyRole(repoId: number, role: RepoRole, consumes: number[]): void {
  update('repos', repoId, { role, consumes: JSON.stringify(consumes), role_source: 'proposed' });
}
