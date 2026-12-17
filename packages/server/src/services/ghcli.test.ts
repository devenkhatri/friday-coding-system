import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseAuthStatus } from './ghcli.js';

// `gh auth status` is human output, not an API, so this is the one place in the
// multi-account path that can quietly rot when the CLI reformats. These fixtures
// are verbatim gh output, kept as-is rather than tidied.

test('reads every account on the host and which one is active', () => {
  const accounts = parseAuthStatus(`github.com
  ✓ Logged in to github.com account jwalzt (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'

  ✓ Logged in to github.com account jwalkoshti21 (keyring)
  - Active account: false
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'
`);

  assert.deepEqual(
    accounts.map(a => a.login),
    ['jwalzt', 'jwalkoshti21'],
  );
  assert.deepEqual(
    accounts.map(a => a.active),
    [true, false],
  );
  assert.deepEqual(accounts[0].scopes, ['gist', 'read:org', 'repo', 'workflow']);
});

test('a single account with no "Active account" line is still the active one', () => {
  const accounts = parseAuthStatus(`github.com
  ✓ Logged in to github.com as octocat (oauth_token)
  ✓ Git operations for github.com configured to use https protocol.
  ✓ Token: gho_************
`);
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].login, 'octocat');
  assert.equal(accounts[0].active, true, 'the only account signed in is the one commands would use');
});

test('no accounts is an empty list, not a crash', () => {
  assert.deepEqual(parseAuthStatus('You are not logged into any GitHub hosts. To log in, run: gh auth login'), []);
  assert.deepEqual(parseAuthStatus(''), []);
});
