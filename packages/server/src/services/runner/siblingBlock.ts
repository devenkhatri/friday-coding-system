import { many } from '../../db.js';
import type { ProjectRow, RepoRow } from '../../db/rows.js';
import * as memory from '../memory.js';
import * as repoContext from '../repoContext.js';
import { truncate } from '../../util.js';
import { taskRepos } from '../tasks.js';
import type { RunRow } from './state.js';

// The sibling block a repo-scope run gets: every other repository in the
// project, budgeted and relevance-gated, so an ordinary single-repository
// stage still knows its project's other repositories exist without paying for
// their full digest and manifest unless the task actually works with them.
// Split out of prompts.ts to keep that file under the ~400-line house limit -
// this is a large, self-contained piece of the memory program's Phase 4/the
// product-tasks plan's Phase 1d, not something prompts.ts's own code touches
// beyond calling syncedReposBlock() once.

const TOOLING_HEADING = '## Tooling the repository ships for Claude Code';

// A synced digest with its leading HTML comment dropped and its tooling
// section, if it has one, cut - leaving only the "# <repo>" heading and its
// "## Conventions" section.
function conventionsOnly(content: string): string {
  const withoutComment = content.replace(/^<!--.*-->\s*\n?/, '');
  const cut = withoutComment.indexOf(TOOLING_HEADING);
  return (cut === -1 ? withoutComment : withoutComment.slice(0, cut)).trim();
}

// A repository's name appearing as a whole word, case-insensitively, in any
// of the given texts - not as a run of characters inside a longer identifier.
// Non-alphanumeric characters in the name (a dot, a dash) are literal, so
// "web.app" matches "web.app" and not "web_app".
function namesRepo(name: string, haystack: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'i').test(haystack);
}

// The bare minimum every other repository gets, whether or not this task
// touches it: its name, its role (or "role not set", until Friday's proposal
// or a person's choice lands - docs/product-tasks-plan.md, Phase 1b), and
// where its checkout sits. When the same task also has a run of its own on
// that repository right now, the note adds where that run's worktree is -
// sibling worktrees of one task sit next to each other on disk, and
// worktreeGuard allows a read across them, so a stage that is told the path
// can actually use it instead of stumbling onto it by accident.
function repoDescriptor(repo: Pick<RepoRow, 'name' | 'path' | 'role'>, liveWorktree: string | null): string {
  const roleText = repo.role ?? 'role not set';
  const base = `${repo.name} (${roleText}, ${repo.path})`;
  return liveWorktree ? `${base}; its work for this task is in ${liveWorktree}` : base;
}

const SIBLINGS_BUDGET = 12_000;

// Another repository's manifest and digest earn a spot in the prompt only
// when this task actually works with it: linked through task_repos, or named
// somewhere the task or this stage says something (the title, the
// description, addressed comments, open updates, the stage's own
// instructions). The run's own repo never appears here - Claude Code loads
// its CLAUDE.md, skills and hooks straight from the worktree. A repo the task
// does not touch still gets one line in a shared index, so the agent knows
// it exists, what it is, and where.
export function syncedReposBlock(run: RunRow, project: ProjectRow | null, texts: string[]): string {
  // A project-scope run has no repository of its own - repo_id is null - so
  // there is no "other repositories" to describe here: the workspace block
  // (workspaceRulesBlock, built from every repository in the project) already
  // carries all of them. Without this check the query below would still come
  // back empty (`id != ?` bound to null matches nothing in SQL), but that is
  // an accident of null comparison semantics, not something to depend on.
  if (run.scope === 'project') return '';
  const others = many<Pick<RepoRow, 'id' | 'name' | 'path' | 'role'>>(
    'SELECT id, name, path, role FROM repos WHERE project_id = ? AND id != ? ORDER BY name',
    run.project_id,
    run.repo_id,
  );
  if (!others.length) return '';

  const linked = new Set(taskRepos(run.task_id));
  const haystack = texts.join('\n');
  const synced = memory.listFiles('project', project);

  // The same task's other runs that are still going, keyed by repository - a
  // stage working beside a sibling run needs that run's worktree, not just
  // the repository's own checkout path.
  const liveRuns = many<Pick<RunRow, 'repo_id' | 'worktree'>>(
    `SELECT repo_id, worktree FROM runs WHERE task_id = ? AND status IN ('running', 'waiting') ORDER BY id`,
    run.task_id,
  );
  const liveWorktreeByRepo = new Map(liveRuns.map(r => [r.repo_id, r.worktree]));

  const details: { descriptor: string; manifestSection: string; digestText: string }[] = [];
  const restLines: string[] = [];
  for (const repo of others) {
    const referenced = linked.has(repo.id) || namesRepo(repo.name, haystack);
    const descriptor = repoDescriptor(repo, liveWorktreeByRepo.get(repo.id) ?? null);
    if (!referenced) {
      restLines.push(descriptor);
      continue;
    }
    const manifest = repoContext.getRow(repo.id)?.manifest?.trim() ?? '';
    const file = synced.find(f => f.name.replace(/\.md$/i, '') === repoContext.memoryName(repo));
    const conventions = file?.content.trim() ? conventionsOnly(file.content) : '';
    details.push({
      descriptor: `${descriptor}.`,
      manifestSection: manifest ? `### What it offers\n${manifest}` : '',
      digestText: conventions ? truncate(conventions, 4000) : '',
    });
  }

  const indexLine = restLines.length ? `Other repositories in this project: ${restLines.join(', ')}.` : '';
  if (!details.length) return indexLine ? `## The project's other repositories\n${indexLine}` : '';

  const heading = "## The project's other repositories (synced from their own Claude setup)";
  // The manifest is the newer, cheaper-to-regenerate half of this block, so a
  // tight budget trims it away first rather than cutting into the conventions
  // digest a run has relied on since the memory program.
  const withManifests = details.map(d => [d.descriptor, d.manifestSection, d.digestText].filter(Boolean).join('\n\n'));
  let body = withManifests.join('\n\n');
  if (body.length > SIBLINGS_BUDGET) {
    const withoutManifests = details.map(d => [d.descriptor, d.digestText].filter(Boolean).join('\n\n'));
    body = truncate(withoutManifests.join('\n\n'), SIBLINGS_BUDGET);
  }
  return indexLine ? `${heading}\n${body}\n\n${indexLine}` : `${heading}\n${body}`;
}
