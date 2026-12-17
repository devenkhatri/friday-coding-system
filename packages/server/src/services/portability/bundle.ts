import crypto from 'node:crypto';
import { getSetting, setSetting } from '../../db.js';
import { HttpError } from '../../util.js';

// Taking work out of one Friday and into another.
//
// The format is a single JSON document rather than an archive: it is
// self-describing, survives being opened in an editor, has no zip edge cases to
// get wrong, and needs no dependency. Binary attachments ride as base64, which
// costs about a third in size and buys not having to ship two files that can be
// separated from each other.
//
// Two rules shape everything here:
//
//   Ids mean nothing across instances. Repos and workflows are exported by name
//   and re-mapped on the way in; nothing is matched on a numeric id.
//
//   Nothing secret travels. No tokens, no GitHub connections, no run transcripts.
//   A run is exported as the metadata that explains what happened - stages,
//   summaries, PR links - not as the conversation that produced it.

// A bundle's format tag is `friday.<task|project>/<major>.<minor>`. Ids never
// cross instances, but the shape of the file itself does need to be checked:
// a reader accepts any bundle of the same major (a missing field already
// reads as empty everywhere in this package, so a new minor never needs a
// migration on the reading side) and refuses a different major outright,
// naming both versions so the person importing understands why.
export const TASK_FAMILY = 'friday.task';
export const TASK_MAJOR = 1;
export const TASK_MINOR = 1;
export const PROJECT_FAMILY = 'friday.project';
export const PROJECT_MAJOR = 1;
export const PROJECT_MINOR = 1;

export const FORMAT = `${TASK_FAMILY}/${TASK_MAJOR}.${TASK_MINOR}`;
export const PROJECT_FORMAT = `${PROJECT_FAMILY}/${PROJECT_MAJOR}.${PROJECT_MINOR}`;

export interface ParsedFormat {
  family: string;
  major: number;
  minor: number;
}

// `friday.task/1` (no minor at all - a 1.0 export from before minors existed)
// reads as `1.0`, same as an explicit `friday.task/1.0`.
const FORMAT_TAG = /^(friday\.(?:task|project))\/(\d+)(?:\.(\d+))?$/;

export function parseFormat(tag: unknown): ParsedFormat | null {
  if (typeof tag !== 'string') return null;
  const m = FORMAT_TAG.exec(tag);
  if (!m) return null;
  return { family: m[1], major: Number(m[2]), minor: m[3] ? Number(m[3]) : 0 };
}

// A trailing ".0" is never shown - it is how FORMAT/PROJECT_FORMAT read for
// major versions with no minor yet, and how the refusal message below names
// the version this Friday reads.
function versionTag(family: string, major: number, minor: number): string {
  return minor ? `${family}/${major}.${minor}` : `${family}/${major}`;
}

// Checks a bundle's envelope and returns it narrowed to a record, throwing the
// same two messages every caller needs: a file that is not this family at all
// (no parsable tag, or a tag from the other family), and a file from a
// different, incompatible major version of this family.
function assertBundle(payload: unknown, family: string, major: number, noun: string): Record<string, unknown> {
  if (!isRecord(payload)) throw new HttpError(400, `this file is not a Friday ${noun} export`);
  const parsed = parseFormat(payload.format);
  if (!parsed || parsed.family !== family) throw new HttpError(400, `this file is not a Friday ${noun} export`);
  if (parsed.major !== major) {
    throw new HttpError(
      400,
      `this file is a ${versionTag(family, parsed.major, parsed.minor)} export; this Friday reads ${versionTag(family, major, 0)}`,
    );
  }
  return payload;
}

export function assertTaskBundle(payload: unknown): Record<string, unknown> {
  return assertBundle(payload, TASK_FAMILY, TASK_MAJOR, 'task');
}

export function assertProjectBundle(payload: unknown): Record<string, unknown> {
  return assertBundle(payload, PROJECT_FAMILY, PROJECT_MAJOR, 'project');
}

// The exporting instance's id: a UUID minted once and kept in `settings`, the
// same mint-on-first-use pattern services/push.ts uses for its VAPID keys.
// Lets an import recognise a task or project it already has, no matter what
// this Friday is called or where it lives.
export function instanceId(): string {
  const existing = getSetting('instance_id');
  if (existing) return existing;
  const id = crypto.randomUUID();
  setSetting('instance_id', id);
  return id;
}

// Big enough for a brand kit's fonts, logos and a few clips, small enough that a
// runaway export is caught rather than exhausting memory. limits.ts derives the
// file budget and the import limit from it.
export const MAX_EXPORT_BYTES = 256 * 1024 * 1024;

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

// Coerces a JSON-safe scalar the way String(v ?? dflt) used to, without the
// "[object Object]" a bad shape would otherwise stringify to: nothing a real
// export writes is an object here, so a value that is not already a string,
// number or boolean just takes the default like a missing field would.
export function str(v: unknown, dflt = ''): string {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : dflt;
}

// A field of an imported bundle carries no guarantee about its shape: a hand
// edited file, an older export, or one from a fork. Every reader in this
// package treats a wrong-shaped field the same as a missing one rather than
// throwing, so only two things about an import can actually fail: the format
// tag (checked by assertTaskBundle/assertProjectBundle above) and a task with
// no title.

// The "task" field of a task bundle, narrowed once so every reader below can
// index into it without re-checking - a missing or wrong-shaped field reads as
// an empty object, the same as every other field in a bundle.
export function taskOf(payload: Record<string, unknown>): Record<string, unknown> {
  return isRecord(payload.task) ? payload.task : {};
}

// Like taskOf, but for a task body that might be the legacy flat subtask shape
// - just title/description/priority/status, no nested "task" key at all. That
// shape is a subset of the real one, so when there is no "task" field the item
// itself already looks like one and is read as-is rather than as empty.
export function taskFieldsOf(item: Record<string, unknown>): Record<string, unknown> {
  return isRecord(item.task) ? item.task : item;
}

// The origin block's identity as a single string, `<instance>:<source id>`, or
// null when the block is missing or malformed. Written onto an imported task's
// own `origin` column, and looked up again by describeTaskImport to spot a
// second import of the same export before anything is written.
export function originKeyOf(payload: Record<string, unknown>): string | null {
  const origin = isRecord(payload.origin) ? payload.origin : null;
  if (!origin) return null;
  const instance = origin.instance;
  const id = Number(origin.id);
  if (typeof instance !== 'string' || !instance || !Number.isFinite(id)) return null;
  return `${instance}:${id}`;
}

// The repo names an exported task carries, newest shape first: every entry of
// task.repos, or the single task.repo a 1.0 export left behind. Shared by the
// preview, the mapping suggestion, and a project import's per-task mapping, so
// all three agree on which names the confirm dialog is allowed to show.
export function repoNamesOf(t: Record<string, unknown>): string[] {
  if (Array.isArray(t.repos) && t.repos.length) {
    return t.repos.map(r => (isRecord(r) ? str(r.name) : '')).filter(Boolean);
  }
  const repo = isRecord(t.repo) ? t.repo : {};
  return repo.name ? [str(repo.name)] : [];
}
