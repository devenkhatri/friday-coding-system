import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, WORKTREES_DIR } from '../env.js';

// Keeps a stage inside the worktree - or worktrees - it owns.
//
// Every run gets its own worktree, but they are siblings in one directory and
// an implement stage runs with permissionMode 'acceptEdits' - so the only thing
// standing between a run and the tree next to it was a sentence in the prompt
// ("Work only in this directory"). Two runs of one task on two repos duplicated
// each other's work in a single tree, and the judge of one then spent its whole
// turn budget busy-waiting on files the other was still rewriting.
//
// So the boundary is enforced rather than asked for: a PreToolUse hook refuses
// a write whose target sits under WORKTREES_DIR but outside every worktree the
// calling stage was handed. Reads are deliberately left alone - looking at a
// sibling repo is often exactly the right thing, and only writing does damage.
//
// A repo-scope run is handed exactly one worktree, its own. A project-scope
// stage (docs/product-tasks-plan.md, Phase 2) works across a whole task
// workspace and is handed every worktree in it, since the whole point of that
// stage is to read and act across repositories rather than being confined to
// one - so settingsFor takes a list of roots, any of which a write may land
// in, rather than a single one.

const GUARD_DIR = path.join(DATA_DIR, 'bin');
const SETTINGS_DIR = path.join(DATA_DIR, 'agent-settings');
const GUARD_FILE = path.join(GUARD_DIR, 'worktree-guard.mjs');

export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Materialised at runtime rather than shipped as a file: DATA_DIR is writable
// and correctly located in every deployment (repo, desktop bundle, test), which
// a path relative to this module is not.
//
// String.raw, so what is written here is exactly what lands in the file: the
// script needs escapes of its own - a regex for a literal backslash, a newline
// in a message - and a plain template literal would eat one level of them.
const GUARD_SOURCE = String.raw`import fs from 'node:fs';
import path from 'node:path';

// Written by Friday (services/worktreeGuard.ts). Edits here are overwritten.
//
// A PreToolUse hook. Exit 2 blocks the call and hands stderr back to the agent
// as the reason; any other exit lets it through. So whatever this script does
// not positively recognise as a write outside the roots it was given falls
// open - a guard rail is not a reason for a run to die.

// argv[2] is the shared directory every sibling worktree lives under
// (WORKTREES_DIR); argv[3..] is the list of roots THIS stage may write inside
// - one worktree for an ordinary repo-scope run, or every worktree of a task's
// workspace for a project-scope stage that spans several repositories.
const root = path.resolve(process.argv[2] || '');
const mine = process.argv.slice(3).map(p => path.resolve(p || ''));

const inside = (parent, child) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

// The tool inputs that name a file. Read never reaches here: only the write
// tools are matched, by the settings file that installs this hook.
const PATH_KEYS = ['file_path', 'notebook_path', 'path'];

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch { process.exit(0); }
let payload = null;
try { payload = JSON.parse(raw); } catch { process.exit(0); }
if (!payload || !root || !mine.length) process.exit(0);

const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : mine[0];
const input = payload.tool_input || {};
const targets = [];
for (const key of PATH_KEYS) {
  if (typeof input[key] === 'string' && input[key]) targets.push(path.resolve(cwd, input[key]));
}

// A shell command is not worth parsing, and does not have to be: the only way
// one reaches another worktree is by naming it, and those names are absolute
// paths under a directory this script knows. Spelling is what matters here,
// quoting and redirection are not.
if (payload.tool_name === 'Bash' && typeof input.command === 'string') {
  const fold = s => (process.platform === 'win32' ? s.toLowerCase() : s);
  const hay = input.command.replace(/\\/g, '/');
  const needle = root.replace(/\\/g, '/');
  for (let at = fold(hay).indexOf(fold(needle)); at !== -1; at = fold(hay).indexOf(fold(needle), at + needle.length)) {
    const tail = hay.slice(at + needle.length);
    const end = tail.search(/[\s'"]/);
    // join(), not resolve(): a leading slash on the tail must not be read as a
    // fresh absolute path and throw the whole match away.
    const target = path.join(root, end === -1 ? tail : tail.slice(0, end));
    if (target !== root) targets.push(target);
  }
}

const foreign = targets.find(t => inside(root, t) && !mine.some(m => inside(m, t)));
if (!foreign) process.exit(0);

process.stderr.write(
  'Blocked: ' + foreign + " is inside another run's worktree.\n" +
  'This stage may only write inside: ' + mine.join(', ') + '\n' +
  'Another run is working in that tree right now and its files are changing under you. ' +
  'If the change belongs in that repository, say so in your stage result instead of editing it here.\n'
);
process.exit(2);
`;

function guardScript(): string {
  fs.mkdirSync(GUARD_DIR, { recursive: true });
  let current = '';
  try {
    current = fs.readFileSync(GUARD_FILE, 'utf8');
  } catch {
    /* first run */
  }
  if (current !== GUARD_SOURCE) fs.writeFileSync(GUARD_FILE, GUARD_SOURCE);
  return GUARD_FILE;
}

// The settings file that installs the hook for one or several worktrees, or
// undefined when none of them are siblings Friday hands out under
// WORKTREES_DIR and so none has a neighbour to keep out of. A single string is
// treated as a list of one, so every existing call site (one worktree per
// repo-scope run) keeps compiling and behaving exactly as before; a
// project-scope stage passes the whole list of worktrees its task workspace
// holds, any of which the write may land in.
export function settingsFor(roots: string | string[]): string | undefined {
  const list = Array.isArray(roots) ? roots : [roots];
  const root = path.resolve(WORKTREES_DIR);
  const mine = [...new Set(list.filter((w): w is string => Boolean(w)).map(w => path.resolve(w)))].filter(
    own => own !== root && isInside(root, own),
  );
  if (!mine.length) return undefined;

  const q = (s: string) => `"${s}"`;
  const body = JSON.stringify(
    {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Write|Edit|MultiEdit|NotebookEdit|Bash',
            hooks: [{ type: 'command', command: [process.execPath, guardScript(), root, ...mine].map(q).join(' ') }],
          },
        ],
      },
    },
    null,
    2,
  );

  fs.mkdirSync(SETTINGS_DIR, { recursive: true });
  // Named from a hash of the full, sorted root list rather than a joined
  // basename: a project-scope stage's roots are repo slugs inside a per-task
  // workspace directory (see runner/workspace.ts), and those basenames are not
  // unique across different tasks the way a single run's own worktree name is
  // - a hash of the whole set never collides where a shortened name might.
  const key = crypto.createHash('sha1').update(mine.slice().sort().join('\n')).digest('hex');
  const file = path.join(SETTINGS_DIR, `${key}.json`);
  let current = '';
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    /* first run */
  }
  if (current !== body) fs.writeFileSync(file, body);
  return file;
}
