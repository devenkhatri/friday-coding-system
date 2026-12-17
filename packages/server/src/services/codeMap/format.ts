import fs from 'node:fs';
import path from 'node:path';

// The map's own on-disk shape: docs/map/README.md as the index, docs/map/*.md
// as area files, each opening with a one-line header comment that makes
// staleness computable without a real markdown parser (stale.ts reads only
// this and the folder listing).

export const MAP_DIR = 'docs/map';
export const INDEX_FILE = 'README.md';

// Tolerant of attribute order and of any attribute being absent - the plan's
// two forms are `<!-- friday-map covers=a/,b.ts synced=abc123 -->` on an area
// file and `<!-- friday-map index synced=abc123 -->` on the index. Path
// prefixes never contain commas or spaces, so a plain token split is enough
// and the server needs no globbing or matching library.
export const HEADER_RE = /^<!--\s*friday-map\b([\s\S]*?)-->\s*$/;

export interface Header {
  index: boolean;
  covers: string[];
  synced: string | null;
}

export interface MapFile {
  file: string; // path relative to root, forward slashes, e.g. 'docs/map/server-runner.md'
  title: string;
  description: string;
  covers: string[];
  synced: string | null;
  body: string; // the file's markdown with the header comment stripped
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

// The header must be the first non-blank line. Returns its index in `lines`,
// or null when the file has none.
function headerLineIndex(lines: string[]): number | null {
  let i = 0;
  while (i < lines.length && lines[i].trim() === '') i++;
  if (i < lines.length && HEADER_RE.test(lines[i].trim())) return i;
  return null;
}

function parseAttrs(attrs: string): Header {
  // A token, not a word search: "index" inside a covered path such as
  // packages/server/src/index.ts must not turn an area file into the index.
  const index = attrs.trim().split(/\s+/).includes('index');
  const coversMatch = /\bcovers=(\S*)/.exec(attrs);
  const covers = coversMatch && coversMatch[1] ? coversMatch[1].split(',').filter(Boolean) : [];
  const syncedMatch = /\bsynced=(\S*)/.exec(attrs);
  const syncedRaw = syncedMatch ? syncedMatch[1] : '';
  const synced = syncedRaw && syncedRaw !== 'pending' ? syncedRaw : null;
  return { index, covers, synced };
}

export function parseHeader(text: string): Header | null {
  const lines = splitLines(text);
  const i = headerLineIndex(lines);
  if (i === null) return null;
  const m = HEADER_RE.exec(lines[i].trim());
  return m ? parseAttrs(m[1]) : null;
}

function renderHeader(h: Header): string {
  const attrs = h.index ? ['index'] : [`covers=${h.covers.join(',')}`];
  attrs.push(`synced=${h.synced ?? 'pending'}`);
  return `<!-- friday-map ${attrs.join(' ')} -->`;
}

// Rewrites the header's `synced`, keeping `covers` (or `index`) as they were;
// a file with no header gets one inserted at the top, with an empty `covers`
// list or the index form when `opts.index` is set. The server is the only
// caller (decision 7: the agent writes `covers`, never `synced`), so `synced`
// here is always a real commit, not `pending`.
export function stampHeader(text: string, synced: string, opts?: { index?: boolean }): string {
  const lines = splitLines(text);
  const i = headerLineIndex(lines);
  if (i !== null) {
    const existing = parseAttrs(HEADER_RE.exec(lines[i].trim())![1]);
    lines[i] = renderHeader({ index: existing.index, covers: existing.covers, synced });
    return lines.join('\n');
  }
  const header = renderHeader({ index: !!opts?.index, covers: [], synced });
  const rest = text.replace(/^(\r?\n)+/, '');
  return rest ? `${header}\n\n${rest}` : `${header}\n`;
}

// Strips the header line (and the blank line typically left after it) so
// title/description extraction and the prompt-facing `body` never see it.
function stripHeader(text: string): string {
  const lines = splitLines(text);
  const i = headerLineIndex(lines);
  if (i === null) return text;
  const rest = lines.slice(i + 1);
  while (rest.length && rest[0].trim() === '') rest.shift();
  return rest.join('\n');
}

function extractTitle(body: string, fallback: string): string {
  const m = /^#\s+(.+)$/m.exec(body);
  return m ? m[1].trim() : fallback;
}

// The first line of the first paragraph: skips headings, list items, table
// rows, code fences and any other HTML comment, then takes that line as-is
// rather than the whole (possibly wrapped) paragraph.
function extractDescription(body: string): string {
  let inFence = false;
  for (const raw of splitLines(body)) {
    const line = raw.trim();
    if (line.startsWith('```') || line.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;
    if (line.startsWith('#')) continue;
    if (line.startsWith('<!--')) continue;
    if (/^[-*+]\s/.test(line)) continue;
    if (/^\d+[.)]\s/.test(line)) continue;
    if (line.startsWith('|')) continue;
    return line.slice(0, 160);
  }
  return '';
}

export function hasMap(root: string): boolean {
  return fs.existsSync(path.join(root, MAP_DIR, INDEX_FILE));
}

export function readMap(root: string): { index: MapFile | null; areas: MapFile[] } {
  const dir = path.join(root, MAP_DIR);
  const names = fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter(f => /\.md$/i.test(f))
        .sort()
    : [];

  let index: MapFile | null = null;
  const areas: MapFile[] = [];
  for (const name of names) {
    const full = path.join(dir, name);
    const text = fs.readFileSync(full, 'utf8');
    const header = parseHeader(text);
    const body = stripHeader(text);
    const file: MapFile = {
      file: path.relative(root, full).split(path.sep).join('/'),
      title: extractTitle(body, path.basename(name, path.extname(name))),
      description: extractDescription(body),
      covers: header?.covers ?? [],
      synced: header?.synced ?? null,
      body,
    };
    if (name === INDEX_FILE) index = file;
    else areas.push(file);
  }
  return { index, areas };
}
