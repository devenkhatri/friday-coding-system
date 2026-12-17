import { test } from 'vitest';
import assert from 'node:assert/strict';
import { loginFromMarker, scrubLogin } from './stageLogin.js';

test('a reported login needs both a user and a password', () => {
  assert.deepEqual(loginFromMarker({ user: ' me@x.io ', password: 'pw-1' }), { user: 'me@x.io', password: 'pw-1' });
  assert.equal(loginFromMarker({ user: 'me@x.io' }), null);
  assert.equal(loginFromMarker({ password: 'pw-1' }), null);
  assert.equal(loginFromMarker('me@x.io:pw-1'), null);
  assert.equal(loginFromMarker(undefined), null);
});

test('a login object in an event is blanked wherever it sits in the event', () => {
  const line = 'FRIDAY_STAGE_RESULT {"status":"done","login":{"user":"me@x.io","password":"hunter2-secret"}}';
  const scrubbed = scrubLogin({ type: 'text', stage: 'verify', text: `Done.\n${line}`, nested: { items: [line] } });
  const json = JSON.stringify(scrubbed);
  assert.equal(json.includes('hunter2-secret'), false);
  assert.equal(json.includes('me@x.io'), false);
  assert.match(String(scrubbed.text), /"status":"done","login":\{"redacted":true\}\}/);
  assert.equal(scrubbed.type, 'text');
});
