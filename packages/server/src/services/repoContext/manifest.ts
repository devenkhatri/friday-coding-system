import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { RepoRole } from '@friday/shared';
import { RUNS_DIR } from '../../env.js';
import { asRecord, parseMarker, truncate } from '../../util.js';
import { runClaude } from '../claude.js';
import { runAs } from '../builtinAgents.js';
import { exists, listDir, rel, SKIP_DIRS } from './scan.js';

// The interface manifest (docs/product-tasks-plan.md, Phase 1c): a second,
// cheaper digest per repository, read only from the handful of files that
// describe what a repository offers its siblings - never the whole tree. A
// role outside these four has no "interface" a sibling calls into, so infra
// and other repositories never get one.

export const MAX_MANIFEST_CHARS = 2_500;
const MANIFEST_MARKER = 'FRIDAY_REPO_MANIFEST';
const INTERFACE_FILE_CAP = 300;

const CODE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rb|go|java|kt|kts|swift|cs|php)$/i;
const TEST_PATH = /(^|\/)(tests?|__tests__|spec)(\/|$)/i;
const TEST_NAME = /[.\-_](test|spec)\.[^./]+$/i;
const isTestFile = (relPath: string) => TEST_PATH.test(relPath) || TEST_NAME.test(relPath);

// Backend: routes, controllers, handlers, resolvers and the schemas they take.
// Web and mobile: the HTTP client code that calls another repository's API.
// A library's files are found separately, from its package manifest's own
// entry points - the plan calls those out by name, not by directory pattern.
const ROLE_PATTERNS: Partial<Record<RepoRole, RegExp>> = {
  backend:
    /(^|\/)(routes?|controllers?|handlers?|endpoints?|resolvers?)(\/|$)|(^|\/)[^/]*(route|controller|handler|endpoint|resolver|schema)[^/]*$/i,
  web: /(^|\/)(api|services?|clients?)(\/|$)|(^|\/)[^/]*(api|client|service)[^/]*$/i,
  mobile: /(^|\/)(api|services?|clients?)(\/|$)|(^|\/)[^/]*(api|client|service)[^/]*$/i,
};

// A candidate path counts only when it exists and sits outside the same
// directories the walk-based roles skip - a published package's "main" often
// points into dist/, but the source it was built from is what an agent should
// read, not the compiled output.
const underSkippedDir = (relPath: string) => relPath.split('/').some(seg => SKIP_DIRS.has(seg));

function libraryEntryPoints(root: string): string[] {
  const out = new Set<string>();
  const add = (p: string) => {
    if (exists(p) && !underSkippedDir(rel(root, p))) out.add(p);
  };
  const pkgPath = path.join(root, 'package.json');
  if (exists(pkgPath)) {
    out.add(pkgPath);
    try {
      const pkg = asRecord(JSON.parse(fs.readFileSync(pkgPath, 'utf8')));
      const candidates: string[] = [];
      for (const key of ['main', 'module', 'types'] as const) {
        const v = pkg[key];
        if (typeof v === 'string') candidates.push(v);
      }
      const flatten = (v: unknown): void => {
        if (typeof v === 'string') candidates.push(v);
        else if (v && typeof v === 'object') for (const vv of Object.values(v as Record<string, unknown>)) flatten(vv);
      };
      flatten(pkg.exports);
      for (const c of candidates) add(path.join(root, c));
    } catch {
      /* an unreadable package.json still leaves the plain index.* fallback below */
    }
  }
  for (const name of ['index.ts', 'index.js', 'index.mjs', 'src/index.ts', 'src/index.js', 'src/index.mjs']) {
    add(path.join(root, name));
  }
  return [...out];
}

function collectFiles(root: string, role: RepoRole | null): string[] {
  if (!role) return [];
  if (role === 'library') return libraryEntryPoints(root).sort();
  const pattern = ROLE_PATTERNS[role];
  if (!pattern) return []; // infra and other have no interface files to read
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= INTERFACE_FILE_CAP || depth > 8) return;
    for (const e of listDir(dir)) {
      if (out.length >= INTERFACE_FILE_CAP) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(full, depth + 1);
      } else if (e.isFile() && CODE_EXT.test(e.name)) {
        const relPath = rel(root, full);
        if (!isTestFile(relPath) && pattern.test(relPath)) out.push(full);
      }
    }
  };
  walk(root, 0);
  return out.sort();
}

export interface ManifestFiles {
  files: string[]; // absolute paths, capped at INTERFACE_FILE_CAP
  hash: string; // sha1 over each file's relative path, size and mtime; empty when there are none
}

// scan()'s sibling for the interface manifest: the files a repository's role
// says are worth reading, and a hash over them so a sync that touched nothing
// relevant costs no agent turn - the same idea as scan()'s own fingerprint.
export function manifestFiles(root: string, role: RepoRole | null): ManifestFiles {
  const files = collectFiles(root, role);
  if (!files.length) return { files, hash: '' };
  const h = crypto.createHash('sha1');
  for (const f of files) {
    const st = fs.statSync(f);
    h.update(`${rel(root, f)}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
  }
  return { files, hash: h.digest('hex') };
}

function manifestPrompt(role: RepoRole, files: string[], root: string): string {
  const heading = role === 'backend' ? 'routes' : role === 'library' ? 'exports' : 'API calls';
  const shape =
    role === 'backend'
      ? 'One line per route: `METHOD /path - request shape - response shape`.'
      : role === 'library'
        ? 'One line per export: `name - one line of what it does`.'
        : 'One line per call this repository makes: `METHOD /path - from module`.';
  return [
    `You are reading a ${role} repository's interface files so Friday can tell another repository in the same project what this one offers, without that other run reading this repository's own code.`,
    `## Read these files\n${files.map(f => `- ${rel(root, f)}`).join('\n')}`,
    '## Write the manifest',
    [
      `- At most ${MAX_MANIFEST_CHARS} characters. Plain markdown: one heading "${heading}:" followed by one line per item, no prose in between.`,
      `- ${shape}`,
      '- Only what the files actually declare or call. Skip anything private or internal that another repository could not reach.',
      '- Read only the files above. Stay brief in your reasoning.',
    ].join('\n'),
    `## Output\nEnd your reply with a single line, raw JSON, no code fence: ${MANIFEST_MARKER} {"manifest":"<the manifest, newlines escaped>"}`,
  ].join('\n\n');
}

export async function manifest(
  repoPath: string,
  role: RepoRole,
  files: string[],
  repoId: number,
): Promise<{ manifest: string; cost: number }> {
  const agent = runAs('repo_manifest');
  const handle = runClaude({
    cwd: repoPath,
    outFile: path.join(RUNS_DIR, `repo-manifest-${repoId}-${Date.now()}.jsonl`),
    prompt: manifestPrompt(role, files, repoPath),
    resume: null,
    model: agent.model,
    effort: agent.effort,
    permissionMode: 'default',
    allowedTools: ['Read', 'Glob', 'Grep'],
    maxTurns: 12,
    timeoutMs: 5 * 60 * 1000,
  });
  const res = await handle.promise;
  if (!res.ok) throw new Error(`the manifest failed: ${truncate(res.error ?? 'unknown failure', 300)}`);
  const parsed = parseMarker(res.resultText, MANIFEST_MARKER) as { manifest?: unknown } | null;
  const text = truncate((typeof parsed?.manifest === 'string' ? parsed.manifest : '').trim(), MAX_MANIFEST_CHARS + 200);
  if (!text) throw new Error('the manifest came back empty');
  return { manifest: text, cost: res.costUsd ?? 0 };
}
