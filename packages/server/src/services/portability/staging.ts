import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { IMPORTS_DIR } from '../../env.js';
import { HttpError } from '../../util.js';
import { isRecord, parseFormat, TASK_FAMILY, PROJECT_FAMILY } from './bundle.js';

// A file is uploaded once. `stage` parses it, decides whether it is a task or a
// project bundle by its format tag alone (the family's own major-version check
// still happens in describeTaskImport/describeProjectImport/importTask/
// importProject, so a refusal for the wrong major names both versions), and
// keeps the raw bytes on disk under a token. `read` is what a preview or a
// confirm calls to get the payload back; both refer to the same token so the
// file is parsed by this module exactly once.
//
// A token is a UUID rather than anything derived from the upload, so a path
// built from it can never climb out of IMPORTS_DIR.
//
// A token is unguessable, but a staged file is someone's private work - it may
// describe tickets, comments, or documents nobody outside its project should
// see - and should never be importable by anyone but its uploader. So every
// staged file is bound to the id of the user who staged it, and `read`/
// `discard` refuse a token presented by anyone else with the same 410 an
// expired token gets, rather than a 403 that would confirm the token exists.

export { IMPORTS_DIR };

export const STAGED_TTL_MS = 15 * 60 * 1000;
const EXPIRED = 'that upload has expired; choose the file again';

const TOKEN_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function fileFor(token: string, userId: number): string {
  return path.join(IMPORTS_DIR, `${token}.${userId}.json`);
}

// Staged filenames carry the owning user's id after the token
// (`<token>.<userId>.json`), so a lookup by token and caller is one stat: a
// token presented by anyone but its uploader names a file that does not exist,
// which is exactly the 410 an expired token gets.
export interface StagedUpload {
  token: string;
  kind: 'task' | 'project';
  payload: Record<string, unknown>;
}

export function stage(raw: Buffer, userId: number): StagedUpload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'that file is not valid JSON');
  }
  if (!isRecord(parsed)) throw new HttpError(400, 'this file is not a Friday export');
  const format = parseFormat(parsed.format);
  const kind = format?.family === TASK_FAMILY ? 'task' : format?.family === PROJECT_FAMILY ? 'project' : null;
  if (!kind) throw new HttpError(400, 'this file is not a Friday export');

  const token = crypto.randomUUID();
  fs.mkdirSync(IMPORTS_DIR, { recursive: true });
  fs.writeFileSync(fileFor(token, userId), raw);
  return { token, kind, payload: parsed };
}

export function read(token: string, userId: number): Record<string, unknown> {
  if (!TOKEN_RE.test(token)) throw new HttpError(410, EXPIRED);
  const file = fileFor(token, userId);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new HttpError(410, EXPIRED);
  }
  if (Date.now() - stat.mtimeMs > STAGED_TTL_MS) {
    throw new HttpError(410, EXPIRED);
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    throw new HttpError(410, EXPIRED);
  }
}

// Best-effort: called after a successful import, but a file that is already
// gone (expired, or a second confirm racing the first) is not an error. Only
// the uploader's own file can be named here, so nobody else's upload can be
// discarded by guessing a token.
export function discard(token: string, userId: number): void {
  if (!TOKEN_RE.test(token)) return;
  try {
    fs.unlinkSync(fileFor(token, userId));
  } catch {
    // already gone
  }
}

// Called once at boot, after ensureDirs. Anything left over from before the
// last shutdown that is now past its window is cleared so the folder does not
// grow forever; a file still within its window is left for whichever preview
// or confirm still refers to it.
export function sweep(): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(IMPORTS_DIR);
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    const file = path.join(IMPORTS_DIR, entry);
    try {
      if (now - fs.statSync(file).mtimeMs > STAGED_TTL_MS) fs.unlinkSync(file);
    } catch {
      // a file removed between readdir and stat/unlink is already the outcome we wanted
    }
  }
}
