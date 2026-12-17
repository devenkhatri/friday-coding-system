import { describe, it, expect, beforeEach } from 'vitest';
import { insert, one, run } from '../db.js';
import { nowIso } from '../util.js';
import { cleanupProject, joinProject, makeOwner, makeProject, makeUser } from '../test/fixtures.js';
import { setRole, removeUser, type RoleActor } from './users.js';

// setRole and removeUser both run only after requireInstanceAdmin (auth.ts) has
// already confirmed the caller is at least an admin, so every test below is about
// the rules the route itself does not enforce: self-touch, the owner-only edge of
// the role hierarchy, and never leaving the instance without an owner.
//
// Both functions check the last-owner rule before the self-touch rule. The only
// account that can ever be "the last remaining owner acted on by someone" is the
// owner acting on themselves - nobody else can hold the owner role required to
// touch an owner while just one exists - so that ordering is what makes the
// last-owner message (rather than the generic self one) reachable at all.

function actorFor(user: { id: number; role: string }): RoleActor {
  return { id: user.id, role: user.role as RoleActor['role'] };
}

beforeEach(() => {
  // Each test builds exactly the owners/admins/members it needs, so a row left
  // over from a previous test never skews an owner-count check.
  run('DELETE FROM users');
});

describe('setRole', () => {
  it('404s on an unknown user', () => {
    const owner = makeOwner();
    expect(() => setRole(actorFor(owner), owner.id + 999, 'admin')).toThrowError(/user not found/);
  });

  it('rejects the last remaining owner demoting themselves', () => {
    const owner = makeOwner();
    expect(() => setRole(actorFor(owner), owner.id, 'admin')).toThrowError(/last remaining owner cannot be demoted/);
  });

  it('rejects a non-owner changing their own role', () => {
    const admin = makeUser({ role: 'admin' });
    expect(() => setRole(actorFor(admin), admin.id, 'member')).toThrowError(/cannot change your own role/);
  });

  it('rejects an owner (among several) changing their own role', () => {
    const owner = makeOwner();
    makeOwner(); // a second owner, so owner is not the last one
    expect(() => setRole(actorFor(owner), owner.id, 'admin')).toThrowError(/cannot change your own role/);
  });

  it('rejects an admin granting the owner role', () => {
    const admin = makeUser({ role: 'admin' });
    const member = makeUser({ role: 'member' });
    expect(() => setRole(actorFor(admin), member.id, 'owner')).toThrowError(
      /only an owner can grant or change the owner role/,
    );
  });

  it('rejects an admin changing an existing owner role', () => {
    const admin = makeUser({ role: 'admin' });
    const owner = makeOwner();
    makeOwner(); // a second owner, so this is not shadowed by the last-owner rule
    expect(() => setRole(actorFor(admin), owner.id, 'admin')).toThrowError(
      /only an owner can grant or change the owner role/,
    );
  });

  it('lets an owner demote a second owner and returns the updated role', () => {
    const owner = makeOwner();
    const secondOwner = makeOwner();
    const updated = setRole(actorFor(owner), secondOwner.id, 'admin');
    expect(updated.role).toBe('admin');
    const row = one<{ role: string }>('SELECT role FROM users WHERE id = ?', secondOwner.id);
    expect(row?.role).toBe('admin');
  });

  it('lets an owner promote a member to admin', () => {
    const owner = makeOwner();
    const member = makeUser({ role: 'member' });
    const updated = setRole(actorFor(owner), member.id, 'admin');
    expect(updated.role).toBe('admin');
  });

  it('lets an owner grant the owner role', () => {
    const owner = makeOwner();
    const member = makeUser({ role: 'member' });
    const updated = setRole(actorFor(owner), member.id, 'owner');
    expect(updated.role).toBe('owner');
  });
});

describe('removeUser', () => {
  it('404s on an unknown user', () => {
    const owner = makeOwner();
    expect(() => removeUser(actorFor(owner), owner.id + 999)).toThrowError(/user not found/);
  });

  it('rejects the last remaining owner removing themselves', () => {
    const owner = makeOwner();
    expect(() => removeUser(actorFor(owner), owner.id)).toThrowError(/last remaining owner cannot be removed/);
  });

  it('rejects a non-owner removing themselves', () => {
    const admin = makeUser({ role: 'admin' });
    expect(() => removeUser(actorFor(admin), admin.id)).toThrowError(/cannot remove yourself/);
  });

  it('rejects an owner (among several) removing themselves', () => {
    const owner = makeOwner();
    makeOwner(); // a second owner, so owner is not the last one
    expect(() => removeUser(actorFor(owner), owner.id)).toThrowError(/cannot remove yourself/);
  });

  it('rejects an admin removing an owner', () => {
    const admin = makeUser({ role: 'admin' });
    const owner = makeOwner();
    makeOwner(); // a second owner, so this is not shadowed by the last-owner rule
    expect(() => removeUser(actorFor(admin), owner.id)).toThrowError(/only an owner can remove an owner/);
  });

  it('removes a non-owner and cascades their sessions and project membership', () => {
    const owner = makeOwner();
    const member = makeUser({ role: 'member' });
    const project = makeProject({ owner: owner.id });
    joinProject(project.id, member.id, 'member');
    insert('sessions', { token: `tok-${member.id}`, user_id: member.id, created_at: nowIso(), expires_at: nowIso() });

    try {
      removeUser(actorFor(owner), member.id);

      expect(one('SELECT id FROM users WHERE id = ?', member.id)).toBeNull();
      expect(one('SELECT * FROM project_members WHERE user_id = ?', member.id)).toBeNull();
      expect(one('SELECT * FROM sessions WHERE user_id = ?', member.id)).toBeNull();
    } finally {
      cleanupProject(project.id);
    }
  });

  it('lets an owner remove another owner when a third owner remains', () => {
    const owner = makeOwner();
    const target = makeOwner();
    makeOwner(); // keeps ownerCount() at 2 after target is removed
    removeUser(actorFor(owner), target.id);
    expect(one('SELECT id FROM users WHERE id = ?', target.id)).toBeNull();
  });
});
