export function slug(s: string, max = 40): string {
  const out = String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max);
  return out || 'task';
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function shortDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export function truncate(s: string | null | undefined, n: number): string {
  if (s == null) return '';
  const str = String(s);
  return str.length > n ? str.slice(0, n) + ' ...[truncated]' : str;
}

// A title cut to at most n characters at a word boundary, with an ellipsis only
// when something was cut. A single word longer than n is cut hard.
export function clipAtWord(s: string, n: number): string {
  const str = s.trim();
  if (str.length <= n) return str;
  const room = str.slice(0, n - 1);
  const space = room.search(/sS*$/);
  const head = space > 0 ? room.slice(0, space) : room;
  return `${head.trimEnd().replace(/[,;:-]+$/, '')}…`;
}

// Callers reaching into a caught `unknown` should use this instead of `${err}`
// or String(err), which stringify plain objects as '[object Object]'.
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

// Express types req.query values as string | ParsedQs | (string | ParsedQs)[] | undefined.
// Query params in this codebase are always plain strings; this narrows that instead
// of stringifying a ParsedQs object into '[object Object]'.
export function qstr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

// Agents end a reply with a marker line like: FRIDAY_STAGE_RESULT {"status":"done"}
// Scan from the last occurrence and brace-match, so prose mentioning the marker earlier
// in the reply cannot win over the real one.
export function parseMarker(text: string | undefined, name: string): unknown {
  if (!text) return null;
  const idx = text.lastIndexOf(name);
  if (idx < 0) return null;
  const after = text.slice(idx + name.length);
  const s = after.indexOf('{');
  if (s < 0) return null;
  let depth = 0,
    inStr = false,
    esc = false;
  for (let j = s; j < after.length; j++) {
    const c = after[j];
    if (esc) {
      esc = false;
      continue;
    }
    if (c === '\\') {
      if (inStr) esc = true;
      continue;
    }
    if (c === '"') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(after.slice(s, j + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

// Narrows a JSON value (from parseMarker, parseJson, or similar) enough to index
// into with dot access, without asserting anything about which keys it actually has.
export function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

// Safely turns a JSON value into display text: a string passes through, anything
// else (including a plain object, which would otherwise stringify as
// '[object Object]') falls back to ''.
export function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Secrets must never land in transcripts, live streams, or board payloads.
// Patterns cover the credentials most likely to pass through an agent's hands.
const SECRET_PATTERNS: [RegExp, string][] = [
  [/sk-ant-[A-Za-z0-9_-]{8,}/g, 'sk-ant-[redacted]'],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, 'gh_[redacted]'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_[redacted]'],
  [/AKIA[0-9A-Z]{12,}/g, 'AKIA[redacted]'],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/g, 'xox-[redacted]'],
  [/eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted-jwt]'],
  [/(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----)/g, '$1[redacted]$2'],
  [
    /\b(password|passwd|secret|token|api[_-]?key|client[_-]?secret)(["']?\s*[:=]\s*["']?)(?!\[redacted\])[^\s"'&,;]{6,}/gi,
    '$1$2[redacted]',
  ],
];

export function redactSecrets(s: string): string {
  for (const [re, repl] of SECRET_PATTERNS) s = s.replace(re, repl);
  return s;
}
