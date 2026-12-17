import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { one, run } from '../db.js';
import { makeOwner, makeProject as makeProjectFixture, withApp } from '../test/fixtures.js';

// Settings manages the machine's GitHub accounts, so these cover the two things
// that are easy to get wrong: adding an account must never be a "switch" that
// displaces the others, and signing one out must not quietly break the projects
// pushing as it.

const gh = vi.hoisted(() => ({
  accounts: [] as { login: string; active: boolean; scopes: string[] }[],
  loggedOut: [] as string[],
}));
vi.mock('../services/ghcli.js', () => ({
  available: async () => true,
  listAccounts: async () => gh.accounts,
  // getCachedAccounts/refreshAccounts wrap available()/listAccounts() with a
  // cache in the real module; these tests never visit the page enough times to
  // care about that cache, so both just report the roster live.
  getCachedAccounts: async () => ({ available: true, accounts: gh.accounts }),
  refreshAccounts: async () => ({ available: true, accounts: gh.accounts }),
  tokenFor: async (login: string) => (gh.accounts.some(a => a.login === login) ? `gho_${login}` : null),
  forgetToken: () => {},
  logout: async (login: string) => {
    gh.loggedOut.push(login);
    gh.accounts = gh.accounts.filter(a => a.login !== login);
  },
}));
const { githubRouter } = await import('./github.js');

/** Uses the "Acct " name prefix so afterEach's cleanup query keeps matching it. */
function makeProject(ownerId: number, account?: string): number {
  const id = makeProjectFixture({ owner: ownerId, name: `Acct ${crypto.randomUUID()}` }).id;
  if (account) run('UPDATE projects SET github_account = ? WHERE id = ?', account, id);
  return id;
}

beforeEach(() => {
  gh.accounts = [
    { login: 'octo-personal', active: true, scopes: ['repo'] },
    { login: 'octo-work', active: false, scopes: ['repo', 'workflow'] },
  ];
  gh.loggedOut = [];
});
afterEach(() => {
  run(`DELETE FROM projects WHERE name LIKE 'Acct %'`);
});

test('the roster names every account and the projects pushing as each', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject(owner, 'octo-work');
  const name = one<any>('SELECT name FROM projects WHERE id = ?', projectId).name;
  await withApp(owner, githubRouter, async base => {
    const body: any = await (await fetch(`${base}/api/github/accounts`)).json();
    assert.deepEqual(
      body.accounts.map((a: any) => a.login),
      ['octo-personal', 'octo-work'],
    );
    assert.deepEqual(
      body.accounts.find((a: any) => a.login === 'octo-work').projects.map((p: any) => p.name),
      [name],
    );
    assert.deepEqual(body.accounts.find((a: any) => a.login === 'octo-personal').projects, []);
    assert.deepEqual(body.orphaned, [], 'nothing is orphaned while the pinned account is signed in');
  });
});

test('a project pinned to an account gh no longer holds is reported as orphaned', async () => {
  const owner = makeOwner().id;
  makeProject(owner, 'octo-gone');
  await withApp(owner, githubRouter, async base => {
    const body: any = await (await fetch(`${base}/api/github/accounts`)).json();
    assert.equal(body.orphaned.length, 1);
    assert.equal(body.orphaned[0].login, 'octo-gone');
  });
});

test('the refresh endpoint returns the same shape as the roster itself', async () => {
  const owner = makeOwner().id;
  await withApp(owner, githubRouter, async base => {
    const res = await fetch(`${base}/api/github/accounts/refresh`, { method: 'POST' });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.deepEqual(
      body.accounts.map((a: any) => a.login),
      ['octo-personal', 'octo-work'],
    );
  });
});

// Adding an account is the `sign-in-github` setup step now (see setup.test.ts),
// so this router has no way to start one - and no way to open a console window.
test('this router does not start a sign-in of its own', async () => {
  const owner = makeOwner().id;
  await withApp(owner, githubRouter, async base => {
    const res = await fetch(`${base}/api/github/accounts`, { method: 'POST' });
    assert.equal(res.status, 404);
    assert.deepEqual(
      gh.accounts.map(a => a.login),
      ['octo-personal', 'octo-work'],
    );
  });
});

test('signing out an account a project pushes as needs a deliberate second press', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject(owner, 'octo-work');
  const name = one<any>('SELECT name FROM projects WHERE id = ?', projectId).name;
  await withApp(owner, githubRouter, async base => {
    const refused = await fetch(`${base}/api/github/accounts/octo-work`, { method: 'DELETE' });
    assert.equal(refused.status, 409);
    assert.match((await refused.json()).error, new RegExp(name));
    assert.deepEqual(gh.loggedOut, [], 'the refusal must not have signed it out anyway');

    const forced = await fetch(`${base}/api/github/accounts/octo-work?force=1`, { method: 'DELETE' });
    assert.equal(forced.status, 200);
    assert.deepEqual(gh.loggedOut, ['octo-work']);
    assert.match((await forced.json()).note, /need another account chosen/);
  });
});

test('an unused account signs out on the first press, and says the token still lives on GitHub', async () => {
  const owner = makeOwner().id;
  await withApp(owner, githubRouter, async base => {
    const res = await fetch(`${base}/api/github/accounts/octo-personal`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.deepEqual(gh.loggedOut, ['octo-personal']);
    assert.match((await res.json()).note, /still valid on GitHub/);
  });
});

test('signing out an account gh does not hold is a 404, not a silent success', async () => {
  const owner = makeOwner().id;
  await withApp(owner, githubRouter, async base => {
    const res = await fetch(`${base}/api/github/accounts/nobody`, { method: 'DELETE' });
    assert.equal(res.status, 404);
    assert.deepEqual(gh.loggedOut, []);
  });
});
