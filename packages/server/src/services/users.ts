import { one, run } from '../db.js';
import { publicUser } from '../auth.js';
import { HttpError } from '../util.js';
import { emitState } from '../sse.js';
import type { UserRow } from '../db/rows.js';
import type { User } from '@friday/shared';

// Role changes and removal for the instance's user list (Settings > People).
//
// Both entry points below are reached only after requireInstanceAdmin (auth.ts)
// has already confirmed the caller is at least an admin, so every check here is
// about what an admin still cannot do to another account: touch their own role
// or membership, grant or strip the owner role without being an owner themselves,
// or leave the instance without a single owner.

/** As much of the caller as the rules below need: who they are and their instance role. */
export type RoleActor = { id: number; role: User['role'] };

function ownerCount(): number {
  return one<{ c: number }>("SELECT COUNT(*) c FROM users WHERE role = 'owner'")!.c;
}

function findUser(id: number): UserRow {
  const row = one<UserRow>('SELECT * FROM users WHERE id = ?', id);
  if (!row) throw new HttpError(404, 'user not found');
  return row;
}

/** Changes another user's instance role, enforcing every People-tab rule server-side.
 *
 * The last-owner check runs before the self-change check so that the one account
 * this can actually happen to - the sole owner acting on themselves, since no one
 * else can hold the owner role required to touch an owner while only one exists -
 * gets the specific "last owner" message instead of the generic self one. Both are
 * still 400s either way. */
export function setRole(actor: RoleActor, userId: number, role: User['role']): User {
  const target = findUser(userId);
  if (target.role === 'owner' && role !== 'owner' && ownerCount() <= 1) {
    throw new HttpError(400, 'the last remaining owner cannot be demoted');
  }
  if (target.id === actor.id) throw new HttpError(400, 'you cannot change your own role');
  if (actor.role !== 'owner' && (target.role === 'owner' || role === 'owner')) {
    throw new HttpError(403, 'only an owner can grant or change the owner role');
  }
  run('UPDATE users SET role = ? WHERE id = ?', role, target.id);
  emitState(); // instance-wide: the user list every admin screen shows just changed
  return publicUser(findUser(target.id));
}

/** Removes a user account, along with everything the users(id) ON DELETE CASCADE /
 * SET NULL foreign keys already cover (sessions, project memberships, GitHub
 * connections, push subscriptions, assistant sessions and corrections).
 *
 * Ordered the same way as setRole: the last-owner check comes before the
 * self-removal check so the sole owner removing themselves gets the specific
 * message. */
export function removeUser(actor: RoleActor, userId: number): void {
  const target = findUser(userId);
  if (target.role === 'owner' && ownerCount() <= 1) {
    throw new HttpError(400, 'the last remaining owner cannot be removed');
  }
  if (target.id === actor.id) throw new HttpError(400, 'you cannot remove yourself');
  if (target.role === 'owner' && actor.role !== 'owner') {
    throw new HttpError(403, 'only an owner can remove an owner');
  }
  run('DELETE FROM users WHERE id = ?', target.id);
  emitState(); // instance-wide: the user list every admin screen shows just changed
}
