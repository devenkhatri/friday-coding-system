import { hasMap, readMap, type MapFile } from '../codeMap/format.js';

// The `## Code map` section a stage prompt gets when the repository (or, for
// a project-scope run, any repository in the workspace) has one
// (docs/code-map-plan.md, decision 8): the index body, capped, and one line
// per area file so the agent opens what it needs with the Read tool instead
// of exploring the tree. Split out of prompts.ts to keep that file under the
// house line limit, the same reason workspaceBlocks.ts and siblingBlock.ts
// exist.

const MAX_INDEX_CHARS = 4000;

// Round two, step 3: an area line's covers suffix stays short even when the
// file covers a dozen paths - folders first (they say the most with the
// fewest characters), then files, capped at three, with the rest counted
// rather than listed.
const MAX_COVERS_SHOWN = 3;

function coversSuffix(covers: string[]): string {
  const folders = covers.filter(c => c.endsWith('/'));
  const files = covers.filter(c => !c.endsWith('/'));
  const ordered = [...folders, ...files];
  const shown = ordered.slice(0, MAX_COVERS_SHOWN);
  const rest = ordered.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ');
}

// Round two, step 3: what plan and investigate are asked to leave behind for
// later stages, and what implement (and fix, reproduce - the other stages
// that write code) are asked to do with it. A stage id the workflow does not
// recognize gets neither line, same as any other stage this plan does not
// name.
const NAMES_AREAS_READ = ['plan', 'investigate'];
const OPENS_AREAS_READ = ['implement', 'fix', 'reproduce'];

function stageAsk(stageId?: string): string {
  if (stageId && NAMES_AREAS_READ.includes(stageId))
    return 'End your result with a line `Map areas read: <file>, <file>` naming the docs/map files you relied on, so later stages open the same ones first.';
  if (stageId && OPENS_AREAS_READ.includes(stageId))
    return 'If an earlier stage of this run named `Map areas read:`, open those files before anything else.';
  return '';
}

// Cuts at a line boundary rather than mid-line, and says so, so a truncated
// index never reads as if it simply ended there.
function truncateIndexBody(body: string): string {
  if (body.length <= MAX_INDEX_CHARS) return body;
  const cut = body.slice(0, MAX_INDEX_CHARS);
  const lastNewline = cut.lastIndexOf('\n');
  const trimmed = lastNewline > 0 ? cut.slice(0, lastNewline) : cut;
  return `${trimmed}\n...`;
}

// `- <file> - <title>` plus the description when it says something the title
// does not, plus the covered prefixes when the agent has bothered to declare
// any - a fresh bootstrap file with `covers` still empty names nothing here.
function areaLine(area: MapFile): string {
  let line = `- ${area.file} - ${area.title}`;
  if (area.description && area.description !== area.title) line += ` - ${area.description}`;
  if (area.covers.length) line += ` - covers ${coversSuffix(area.covers)}`;
  return line;
}

function mapSection(index: MapFile, areas: MapFile[], areaHeading: '###' | '####'): string {
  return [truncateIndexBody(index.body.trimEnd()), '', `${areaHeading} Area files`, ...areas.map(areaLine)].join('\n');
}

interface RepoMap {
  name?: string;
  index: MapFile;
  areas: MapFile[];
}

// One entry per directory to look for a map in - a repo-scope run's own
// worktree, or every repository of a project-scope run's task workspace. A
// directory with no `docs/map/README.md` contributes nothing, silently: the
// map is opt-in by presence (decision 10), not an error for a repository that
// has none.
export function codeMapBlock(dirs: { dir: string; name?: string }[], opts: { stageId?: string } = {}): string {
  const repos: RepoMap[] = [];
  for (const { dir, name } of dirs) {
    if (!hasMap(dir)) continue;
    const { index, areas } = readMap(dir);
    if (!index) continue;
    repos.push({ name, index, areas });
  }
  if (!repos.length) return '';

  // Appended as its own trailing paragraph, after the index and area files,
  // rather than folded into the intro sentence - so it reads as an
  // instruction about this stage's own output, not a rewrite of what the map
  // is for, and so the index body's truncation point (measured from the intro
  // sentence to the area heading) never shifts with the stage asking it.
  const ask = stageAsk(opts.stageId);

  if (repos.length === 1) {
    return [
      '## Code map',
      'This repository keeps a map of itself under docs/map/. Read the index below, then open only the area files that cover what this task touches instead of exploring the tree.',
      mapSection(repos[0].index, repos[0].areas, '###'),
      ask,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  const sections = repos.map(repo =>
    [`### ${repo.name ?? '(unnamed repository)'}`, mapSection(repo.index, repo.areas, '####')].join('\n\n'),
  );
  return [
    '## Code map',
    'These repositories keep maps of themselves under docs/map/. Read the index below, then open only the area files that cover what this task touches instead of exploring the tree.',
    ...sections,
    ask,
  ]
    .filter(Boolean)
    .join('\n\n');
}
