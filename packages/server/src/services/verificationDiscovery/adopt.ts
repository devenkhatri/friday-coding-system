import fs from 'node:fs';
import { many, run } from '../../db.js';
import * as memory from '../memory.js';
import type { ProjectRef } from '../memory.js';
import { normalizeVerification, type VerificationSettings } from '../verification.js';
import { log } from '../../log.js';
import { errorMessage } from '../../util.js';

// Adopting what projects already answered (docs/verification-discovery-plan.md):
// before discovery, a verification stage asked a person one field at a time and
// recorded each answer as a bullet in the project tier's verification.md. A
// project that answered completely keeps that answer as its recipe.

const VERIFICATION_FILE = 'verification.md';
const FIELD_LINE_RE = /^-\s*\([^)]*\)\s*(kind|start|avd|appId):\s*`([^`]*)`\s*$/;

type FieldName = 'kind' | 'start' | 'avd' | 'appId';

// Every recorded field, last bullet per field wins; an empty value is a
// tombstone that clears the field.
function readFields(project: ProjectRef): Partial<Record<FieldName, string>> {
  const dir = memory.memoryDir('project', project);
  if (!dir || !fs.existsSync(dir)) return {};
  const out: Partial<Record<FieldName, string>> = {};
  for (const rawLine of memory.readFile(dir, VERIFICATION_FILE).content.split('\n')) {
    const m = FIELD_LINE_RE.exec(rawLine.trim());
    if (!m) continue;
    const [, field, value] = m as unknown as [string, FieldName, string];
    if (value === '') delete out[field];
    else out[field] = value;
  }
  return out;
}

// The recipe the notes describe, or null when they are incomplete or fail
// validation. The old opt-out ("none") becomes "other": nothing to start.
function recipeFromNotes(fields: Partial<Record<FieldName, string>>): VerificationSettings | null {
  const { kind, start, avd, appId } = fields;
  try {
    if (kind === 'none' || kind === 'other') return normalizeVerification({ kind: 'other' });
    if ((kind === 'web' || kind === 'desktop') && start) return normalizeVerification({ kind, start });
    if (kind === 'android' && avd && appId) return normalizeVerification({ kind, avd, appId });
  } catch {
    /* an invalid note is left for discovery */
  }
  return null;
}

// Idempotent: only a project whose column is still null is looked at, and a
// recipe is written only while it is still null, so a second boot changes
// nothing. The note file itself is left alone. Returns how many were adopted.
export function adoptRecordedNotes(): number {
  let adopted = 0;
  const projects = many<{ id: number; dir: string; root_path: string | null }>(
    'SELECT id, dir, root_path FROM projects WHERE verification IS NULL',
  );
  for (const p of projects) {
    try {
      const settings = recipeFromNotes(readFields(p));
      if (!settings) continue;
      const res = run(
        'UPDATE projects SET verification = ? WHERE id = ? AND verification IS NULL',
        JSON.stringify(settings),
        p.id,
      );
      if (res.changes) adopted++;
    } catch (err) {
      log.warn(`could not adopt the verification notes of project ${p.id}: ${errorMessage(err)}`);
    }
  }
  return adopted;
}
