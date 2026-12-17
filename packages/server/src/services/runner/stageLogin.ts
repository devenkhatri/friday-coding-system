import { asRecord, str } from '../../util.js';
import type { VerificationLogin } from '../verification.js';

// The sign-in a stage found or was given and reports in its FRIDAY_STAGE_RESULT
// as "login":{"user","password"} (appVerifyBlock in prompts.ts). finishStage
// saves it into the project's recipe; everywhere else it is stripped, because
// the password must never reach a run event, a note, a memory note or a lesson.

export function loginFromMarker(raw: unknown): VerificationLogin | null {
  const r = asRecord(raw);
  const user = str(r.user).trim();
  const password = str(r.password);
  return user && password ? { user, password } : null;
}

const LOGIN_IN_TEXT = /"login"\s*:\s*\{[^}]*\}/g;

function scrub(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(LOGIN_IN_TEXT, '"login":{"redacted":true}');
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)]));
  }
  return value;
}

// A transcript event with any "login":{...} object in its text blanked, so the
// raw result line an agent wrote is never shown with the password in it.
export function scrubLogin(event: Record<string, unknown>): Record<string, unknown> {
  return scrub(event) as Record<string, unknown>;
}
