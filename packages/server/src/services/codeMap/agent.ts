import fs from 'node:fs';
import path from 'node:path';
import { RUNS_DIR } from '../../env.js';
import { runClaude } from '../claude.js';
import { runAs } from '../builtinAgents.js';
import { git } from '../gitops.js';
import { truncate } from '../../util.js';
import { INDEX_FILE, MAP_DIR, stampHeader, type MapFile } from './format.js';

// The code_map built-in agent: the two prompts it is given, the one call that
// runs it, and the two things the server does around it - confine it to
// docs/map/ and stamp the headers itself (decisions 6 and 7 in
// docs/code-map-plan.md). The agent is trusted to describe the code, never to
// decide what it may touch or which commit a file was checked against.

const AGENT_TIMEOUT_MS = 12 * 60 * 1000;
const MAX_TURNS = 60;
const MAX_DIFF_CHARS = 4_000;

// The shape rule both prompts end with, so a bootstrap and a refresh cannot
// drift into writing two different kinds of file.
const SHAPE = [
  `- Every file lives in \`${MAP_DIR}/\`. Touch nothing else in this repository: no source file, no other document, no configuration.`,
  `- Every file's first line is a header comment. An area file: \`<!-- friday-map covers=path/one/,path/two.ts synced=pending -->\`. The index (\`${MAP_DIR}/${INDEX_FILE}\`): \`<!-- friday-map index synced=pending -->\`.`,
  '- `covers` is a comma-separated list of path prefixes from the repository root, no globs and no spaces. A prefix ending in `/` is a folder and covers everything under it; any other prefix is one exact file.',
  "- Every prefix must be a path that really exists. Never invent a file or a folder, and never name a file you have not read or listed. Prefer a folder prefix when an area owns the whole folder. A file's tests (`x.test.ts`) count as covered by `x.ts`, so never list them separately.",
  '- Always write `synced=pending`. Friday stamps the real commit afterwards; a commit you write yourself is overwritten.',
].join('\n');

export function bootstrapPrompt(repoName: string): string {
  return [
    `You are writing the code map for the repository "${repoName}": a small folder of markdown, committed with the code, that an AI agent reads instead of exploring the tree at the start of every task.`,
    [
      '## Read first',
      '- `CLAUDE.md`, `AGENTS.md`, `docs/architecture.md` and `README.md`, each only if it exists - they are the best sources you have.',
      '- Then the tree itself: list the folders, and read enough of the files that matter to say what each area is for. Stay inside this repository.',
    ].join('\n'),
    [
      `## Write \`${MAP_DIR}/${INDEX_FILE}\``,
      'Under about 80 lines, in this order: the `#` title, two sentences on what this repository is and the stack it runs on, a `## Folders` section with one bullet per top-level folder (`- \\`packages/server/\\` - what it is`), and a `## Areas` table with the columns Area, File and What it covers, one row per area file, naming the file to open.',
    ].join('\n'),
    [
      '## Write between 4 and 12 area files',
      `One file per part of the code, named for it (\`${MAP_DIR}/server-runner.md\`), each between about 30 and 150 lines of dense bullets and covering a real, disjoint part of the tree. Each one holds:`,
      '- the `#` title, matching its row in the index;',
      '- one paragraph on what this area is for and its one-sentence lifecycle;',
      '- `## Files` - a bullet per file that matters, with what it does and the names worth knowing;',
      '- `## How it fits` - who calls it, what it calls, which tables it owns, which events it emits;',
      '- `## Rules` - the three or four things an agent must not get wrong here, each with the file that enforces it.',
      'Between them the area files should cover every folder a task is likely to touch; leave build output, vendored code and lockfiles uncovered.',
    ].join('\n'),
    `## Rules\n${SHAPE}`,
    [
      '## Before you finish',
      'Glob the top-level source folders again and check each one against the `covers` lists you wrote.',
      "A folder a task is likely to touch must fall under some file's `covers`; extend an existing list or add another area file rather than leaving it out.",
      'Only build output, vendored code and lockfiles may stay uncovered.',
    ].join('\n'),
    'Work with Read, Glob, Grep and Write. Be brief in your reasoning and spend the turns on reading the code.',
  ].join('\n\n');
}

export function refreshPrompt(stale: MapFile[], uncovered: string[], indexStale: boolean, diffSummary: string): string {
  const list = stale.length
    ? stale.map(f => `- \`${f.file}\` - ${f.title}, covers ${f.covers.join(', ') || '(nothing yet)'}`).join('\n')
    : '- (no area file is stale; only the index needs looking at)';
  const strays = uncovered.length
    ? `## Paths no area file covers\nThese changed and belong to no area yet. Extend an existing file's \`covers\` when one of them belongs there; add one new area file, and its row in the index, only when a group of them genuinely belongs nowhere.\n${uncovered
        .slice(0, 60)
        .map(p => `- \`${p}\``)
        .join('\n')}`
    : '';
  return [
    "You are refreshing this repository's code map: the markdown under `docs/map/` that an AI agent reads instead of exploring the tree. The code changed; the map must catch up.",
    `## What changed\n\`\`\`\n${diffSummary || '(no diff summary available; read the files instead)'}\n\`\`\``,
    `## Rewrite exactly these files\n${list}${indexStale ? `\n- \`${MAP_DIR}/${INDEX_FILE}\` - the index: its folder list and its Areas table` : ''}`,
    strays,
    [
      '## How',
      'Read the files an entry covers before you rewrite it, and change only what the diff made wrong: a file that no longer exists, a name that moved, a rule that changed, a new file worth a bullet. Keep every area file between about 30 and 150 lines of dense bullets and the index under 80. Leave a file alone if the diff did not actually change what it says.',
    ].join('\n'),
    `## Rules\n${SHAPE}`,
    'Work with Read, Glob, Grep, Edit and Write. Be brief in your reasoning and spend the turns on reading the code.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

// One map session. `tag` only names the event file, so a run's refresh and a
// base sync's bootstrap are told apart on disk.
export async function runMapAgent(dir: string, prompt: string, tag: string): Promise<{ cost: number }> {
  const agent = runAs('code_map');
  const handle = runClaude({
    cwd: dir,
    outFile: path.join(RUNS_DIR, `code-map-${tag}-${Date.now()}.jsonl`),
    prompt,
    resume: null,
    model: agent.model,
    effort: agent.effort,
    permissionMode: 'acceptEdits',
    allowedTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write'],
    maxTurns: MAX_TURNS,
    timeoutMs: AGENT_TIMEOUT_MS,
  });
  const res = await handle.promise;
  if (!res.ok) throw new Error(`the code map agent failed: ${truncate(res.error ?? 'unknown failure', 300)}`);
  return { cost: res.costUsd ?? 0 };
}

interface StatusEntry {
  x: string;
  y: string;
  paths: string[];
}

// `git status --porcelain -z`, parsed. -z rather than the line form because a
// path with a space or a non-ASCII byte comes back quoted otherwise, and a
// rename entry carries its original path as the next NUL-terminated field.
// --untracked-files=all because the default collapses a brand new directory to
// its top folder: a bootstrap that creates `docs/map/` in a repository with no
// `docs/` at all would otherwise be reported as one untracked `docs/` entry,
// which reads as "outside the map" and would be deleted.
async function statusEntries(dir: string): Promise<StatusEntry[]> {
  const { stdout } = await git(
    ['-c', 'core.quotepath=false', 'status', '--porcelain', '-z', '--untracked-files=all'],
    dir,
  );
  const tokens = stdout.split('\0');
  const entries: StatusEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    const x = t[0];
    const y = t[1];
    const paths = [t.slice(3)];
    // R/C entries are "XY <new>\0<original>\0"; both paths need handling.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const original = tokens[++i];
      if (original) paths.push(original);
    }
    entries.push({ x, y, paths });
  }
  return entries;
}

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '');
const inMap = (p: string): boolean => p === MAP_DIR || p.startsWith(`${MAP_DIR}/`);

// Dropping a stray file must not leave the folder the agent invented behind:
// git tracks no directories, so nothing else would ever clean it up.
function removePath(root: string, rel: string): void {
  fs.rmSync(path.join(root, rel), { recursive: true, force: true });
  const stop = path.resolve(root);
  let parent = path.dirname(path.resolve(root, rel));
  while (parent !== stop && parent.startsWith(stop)) {
    try {
      if (fs.readdirSync(parent).length) break;
      fs.rmdirSync(parent);
    } catch {
      break;
    }
    parent = path.dirname(parent);
  }
}

/**
 * Decision 6: the agent ran with edits accepted, so the guarantee that it
 * touched nothing but the map is enforced here, afterwards. Everything outside
 * `docs/map/` goes back to what HEAD says it is, and anything the agent created
 * out there is deleted. Only paths git itself listed are removed - never
 * `git clean -fd` over the tree, which would also take the attachments and
 * documents Friday stages under `.friday/`.
 *
 * `keep` is the set of paths that were already dirty before the agent ran; a
 * caller working in a live run's worktree passes it so the run's own
 * uncommitted work is not reverted along with the agent's stray edits.
 *
 * Returns the map files that are modified, added or deleted.
 */
export async function confine(dir: string, keep?: ReadonlySet<string>): Promise<string[]> {
  const changed = new Set<string>();
  for (const entry of await statusEntries(dir)) {
    for (const raw of entry.paths) {
      const rel = norm(raw);
      if (!rel) continue;
      if (inMap(rel)) {
        changed.add(rel);
        continue;
      }
      if (keep?.has(rel)) continue;
      if (entry.x === '?') {
        removePath(dir, rel);
        continue;
      }
      // Tracked: drop whatever the agent staged, then restore the path from
      // HEAD - or delete it when HEAD has no such file, which is the honest
      // undo of an added or renamed-into path.
      await git(['reset', '-q', '--', rel], dir).catch(() => {});
      const inHead = await git(['cat-file', '-e', `HEAD:${rel}`], dir).then(
        () => true,
        () => false,
      );
      if (inHead) await git(['checkout', '-q', '--', rel], dir).catch(() => {});
      else removePath(dir, rel);
    }
  }
  return [...changed].sort();
}

// The paths already dirty before the agent runs, for confine()'s `keep`.
export async function dirtyPaths(dir: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (const entry of await statusEntries(dir)) for (const p of entry.paths) if (norm(p)) out.add(norm(p));
  return out;
}

// Decision 7: the server writes `synced`, never the agent. A file the agent
// deleted is skipped rather than recreated.
export function stamp(dir: string, files: string[], sha: string): void {
  for (const rel of files) {
    const full = path.join(dir, rel);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    fs.writeFileSync(full, stampHeader(text, sha, { index: path.basename(rel) === INDEX_FILE }));
  }
}

// What the refresh prompt is told changed: the commits since `fromRef` plus
// whatever the working tree carries on top, as names and line counts only.
export async function diffSummary(dir: string, fromRef: string): Promise<string> {
  const stat = (args: string[]) =>
    git(['-c', 'core.quotepath=false', 'diff', '--stat', ...args], dir).then(
      r => r.stdout.trim(),
      () => '',
    );
  const parts = [await stat([`${fromRef}..HEAD`]), await stat(['HEAD'])].filter(Boolean);
  return truncate(parts.join('\n'), MAX_DIFF_CHARS);
}
