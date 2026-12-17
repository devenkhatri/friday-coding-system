import { spawnSync } from 'node:child_process';
import { HttpError } from '../util.js';
import type { GitIdentity } from '@friday/shared';

// The name and email Git stamps on every commit an agent makes on this machine.
// Global config, because runs happen in many repositories and the person setting
// Friday up should not have to know that Git keeps this per repository too.

function read(key: string): string {
  try {
    const res = spawnSync('git', ['config', '--global', '--get', key], { encoding: 'utf8', windowsHide: true });
    return res.status === 0 ? (res.stdout || '').trim().split(/\r?\n/)[0] : '';
  } catch {
    return '';
  }
}

export function readIdentity(): GitIdentity {
  return { name: read('user.name'), email: read('user.email') };
}

// Writes both halves; an empty half is refused rather than written, since a
// commit with a blank author is what the check exists to prevent.
export function writeIdentity(identity: GitIdentity): GitIdentity {
  const name = identity.name.trim();
  const email = identity.email.trim();
  if (!name) throw new HttpError(400, 'a name is needed');
  if (!email || !email.includes('@')) throw new HttpError(400, 'an email address is needed');
  for (const [key, value] of [
    ['user.name', name],
    ['user.email', email],
  ] as const) {
    const res = spawnSync('git', ['config', '--global', key, value], { encoding: 'utf8', windowsHide: true });
    if (res.error || res.status !== 0) {
      throw new HttpError(
        500,
        `could not write ${key}: ${(res.stderr || res.error?.message || '').trim() || 'git failed'}`,
      );
    }
  }
  return { name, email };
}
