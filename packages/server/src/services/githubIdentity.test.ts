import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { one, run, setSetting } from '../db.js';
import { makeUser, makeProject, makeGithubConnection } from '../test/fixtures.js';

// ghcli shells out to the real GitHub CLI, which is not a fixture: the accounts on
// the machine running the tests are whatever the developer happens to have signed
// in. Stubbing it is what makes the resolution order testable at all.
const accounts = vi.hoisted(() => ({ tokens: new Map<string, string>() }));
vi.mock('./ghcli.js', () => ({
  available: async () => true,
  listAccounts: async () =>
    [...accounts.tokens.keys()].map((login, i) => ({ login, active: i === 0, scopes: ['repo'] })),
  tokenFor: async (login: string) => accounts.tokens.get(login) ?? null,
}));

const ghIdentity = await import('./githubIdentity.js');

function newProject(createdBy: number, githubAccount?: string): number {
  const { id } = makeProject({ owner: createdBy, name: `Identity ${crypto.randomUUID()}` });
  if (githubAccount) run('UPDATE projects SET github_account = ? WHERE id = ?', githubAccount, id);
  return id;
}

beforeEach(() => {
  accounts.tokens.clear();
  setSetting('github_client_id', '');
  setSetting('github_client_secret', '');
});

// ---------- who the project pushes as ----------

test("a pinned account wins over everybody's connection, including the person who pressed go", async () => {
  accounts.tokens.set('octo-work', 'gho_work');
  const owner = makeUser({ name: 'Test' }).id;
  const other = makeUser({ name: 'Test' }).id;
  const projectId = newProject(owner, 'octo-work');
  makeGithubConnection(projectId, other, 'octo-personal', { token: 'gho_personal' });
  try {
    const identity = await ghIdentity.writeIdentity(projectId, other);
    assert.equal(identity.login, 'octo-work');
    assert.equal(identity.token, 'gho_work');
    assert.equal(identity.source, 'project-account');
  } finally {
    run('DELETE FROM projects WHERE id = ?', projectId);
  }
});

test("an unattended run still has an account to be: it falls back to the project creator's connection", async () => {
  const owner = makeUser({ name: 'Test' }).id;
  const projectId = newProject(owner);
  makeGithubConnection(projectId, owner, 'octo-owner', { token: 'gho_owner' });
  try {
    // userId null is how the scheduler starts a run.
    const identity = await ghIdentity.writeIdentity(projectId, null);
    assert.equal(identity.login, 'octo-owner');
    assert.equal(identity.source, 'owner-connection');
  } finally {
    run('DELETE FROM projects WHERE id = ?', projectId);
  }
});

test('with nothing configured it stays ambient rather than inventing an account', async () => {
  const owner = makeUser({ name: 'Test' }).id;
  const projectId = newProject(owner);
  try {
    const identity = await ghIdentity.writeIdentity(projectId, owner);
    assert.equal(identity.token, null);
    assert.equal(identity.source, 'gh-default');
  } finally {
    run('DELETE FROM projects WHERE id = ?', projectId);
  }
});

test('a pinned account gh has since forgotten does not silently become somebody else', async () => {
  accounts.tokens.set('octo-personal', 'gho_personal'); // signed in, but not the pinned one
  const owner = makeUser({ name: 'Test' }).id;
  const projectId = newProject(owner, 'octo-work');
  try {
    const identity = await ghIdentity.writeIdentity(projectId, owner);
    assert.notEqual(identity.login, 'octo-personal', 'a missing account must never fall through to whoever is active');
    const project = one<any>('SELECT * FROM projects WHERE id = ?', projectId);
    assert.match(ghIdentity.unresolvedNote(project, identity), /octo-work/);
  } finally {
    run('DELETE FROM projects WHERE id = ?', projectId);
  }
});

// ---------- what a person can read ----------

test("reads go through the caller's own connection, never a teammate's", async () => {
  setSetting('github_client_id', 'abc');
  setSetting('github_client_secret', 'shh');
  const owner = makeUser({ name: 'Test' }).id;
  const teammate = makeUser({ name: 'Test' }).id;
  const projectId = newProject(owner);
  makeGithubConnection(projectId, owner, 'octo-owner', { token: 'gho_owner' });
  try {
    const mine = await ghIdentity.readIdentity(projectId, owner);
    assert.equal(mine.token, 'gho_owner');

    const theirs = await ghIdentity.readIdentity(projectId, teammate);
    assert.equal(theirs.token, null, "a member who has not connected must not ride on the owner's token");
    assert.equal(theirs.source, 'none');
  } finally {
    run('DELETE FROM projects WHERE id = ?', projectId);
  }
});

test("with no OAuth App on the instance, reads fall back to the project's own account", async () => {
  accounts.tokens.set('octo-work', 'gho_work');
  const owner = makeUser({ name: 'Test' }).id;
  const projectId = newProject(owner, 'octo-work');
  try {
    const identity = await ghIdentity.readIdentity(projectId, owner);
    assert.equal(identity.token, 'gho_work', 'there is no per-user identity to protect when no OAuth App exists');
  } finally {
    run('DELETE FROM projects WHERE id = ?', projectId);
  }
});
