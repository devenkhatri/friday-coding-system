import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Device, findNode, parseHierarchy } from '../src/android.mjs';
import { flow, slug } from '../src/index.mjs';

// The Android driver against a stand-in adb: what a flow asks the device for,
// and what it leaves on disk, is exactly the web helper's shape.

const FAKE = fileURLToPath(new URL('./fake-adb.mjs', import.meta.url));
let dir = '';
const calls = () =>
  fs.existsSync(path.join(dir, 'adb.log'))
    ? fs
        .readFileSync(path.join(dir, 'adb.log'), 'utf8')
        .trim()
        .split('\n')
        .map(l => JSON.parse(l))
    : [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-android-'));
  process.env.FRIDAY_ADB = FAKE;
  process.env.FAKE_ADB_LOG = path.join(dir, 'adb.log');
  process.env.FAKE_ADB_STATE = path.join(dir, 'signed-in');
});
afterEach(() => {
  delete process.env.FRIDAY_ADB;
  delete process.env.FAKE_ADB_LOG;
  delete process.env.FAKE_ADB_STATE;
  delete process.env.FRIDAY_APP_KIND;
  delete process.env.FRIDAY_DEVICE_SERIAL;
  delete process.env.FRIDAY_APP_ID;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a hierarchy dump parses into nodes with centres, and selectors find by text, id tail, description or regexp', () => {
  const nodes = parseHierarchy(
    `<hierarchy><node text="Sign &amp; go" resource-id="com.app:id/submit" content-desc="" bounds="[100,200][300,400]" clickable="true"/><node text="" resource-id="" content-desc="Email" bounds="[0,0][10,10]"/></hierarchy>`,
  );
  assert.deepEqual(
    nodes.map(n => [n.text, n.id, n.desc, n.center]),
    [
      ['Sign & go', 'com.app:id/submit', '', { x: 200, y: 300 }],
      ['', '', 'Email', { x: 5, y: 5 }],
    ],
  );
  assert.equal(findNode(nodes, { text: 'Sign & go' })?.id, 'com.app:id/submit');
  assert.equal(findNode(nodes, { id: 'submit' })?.text, 'Sign & go');
  assert.equal(findNode(nodes, { desc: 'Email' })?.center.x, 5);
  assert.equal(findNode(nodes, { text: /sign/i })?.id, 'com.app:id/submit');
  assert.equal(findNode(nodes, { text: 'Nope' }), null);
  assert.deepEqual(findNode(nodes, { x: 7, y: 9 }).center, { x: 7, y: 9 });
});

test('the device taps where the screen says the element is, types with spaces escaped, and screenshots through screencap', async () => {
  const d = new Device('emulator-5554', 'com.example.app');
  await d.launch();
  const node = await d.tap({ text: 'Sign in' });
  await d.type('jwal one');
  await d.type('battery level check');
  await d.press('back');
  await d.screenshot(path.join(dir, 'shot.png'));
  assert.deepEqual(node.center, { x: 540, y: 750 });
  const asked = calls().map(c => c.slice(2).join(' '));
  assert.ok(
    asked.includes('shell monkey -p com.example.app -c android.intent.category.LAUNCHER 1'),
    'launched through the launcher intent',
  );
  assert.ok(asked.includes('shell input tap 540 750'), 'tapped the centre of the Sign in button');
  assert.ok(asked.includes('shell input text jwal%sone'), 'typed with the space escaped');
  assert.deepEqual(
    asked.filter(c => /^shell input text (battery|level|eck)/.test(c)),
    ['shell input text battery%s', 'shell input text level%sch', 'shell input text eck'],
    'a long string goes in short pieces',
  );
  assert.ok(asked.includes('shell input keyevent 4'), 'back is keycode 4');
  assert.ok(fs.statSync(path.join(dir, 'shot.png')).size > 0);
});

test('waiting for something that never appears fails with what was looked for', async () => {
  const d = new Device('emulator-5554', 'com.example.app');
  await assert.rejects(
    d.waitFor({ text: 'Nowhere' }, { timeout: 700 }),
    /waiting for text="Nowhere" on screen: not found within 700ms/,
  );
});

test('an Android flow records, takes a still per step, and writes the same manifest a web flow does', async () => {
  process.env.FRIDAY_APP_KIND = 'android';
  process.env.FRIDAY_DEVICE_SERIAL = 'emulator-5554';
  process.env.FRIDAY_APP_ID = 'com.example.app';
  const out = path.join(dir, 'evidence');

  const r = await flow(
    'Sign in and land on home',
    async ({ device, step }) => {
      await device.launch();
      await step('The sign-in screen shows', async () => {
        await device.waitFor({ text: 'Welcome back' });
      });
      await step('Sign in', async () => {
        await device.tap({ id: 'submit' });
        await device.waitFor({ text: /Good evening/ });
      });
      await step('Something that is not there', async () => {
        await device.waitFor({ text: 'Settings' }, { timeout: 600 });
      });
    },
    { outDir: out },
  );

  const flowDir = path.join(out, slug('Sign in and land on home'));
  const manifest = JSON.parse(fs.readFileSync(path.join(flowDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(
    {
      status: manifest.status,
      target: manifest.target,
      video: manifest.video,
      steps: manifest.steps.map(s => `${s.name}:${s.status}`),
      stills: manifest.steps.every(s => s.screenshot && fs.existsSync(path.join(flowDir, s.screenshot))),
      videoOnDisk: fs.existsSync(path.join(flowDir, 'flow.mp4')),
      dir: r.dir,
    },
    {
      status: 'failed',
      target: { kind: 'android', url: 'com.example.app' },
      video: 'flow.mp4',
      steps: ['The sign-in screen shows:passed', 'Sign in:passed', 'Something that is not there:failed'],
      stills: true,
      videoOnDisk: true,
      dir: flowDir,
    },
  );
  assert.match(manifest.steps[2].error, /waiting for text="Settings"/);
  const asked = calls().map(c => c.slice(2).join(' '));
  assert.ok(
    asked.some(a => a.startsWith('shell screenrecord --time-limit 180 /data/local/tmp/friday-flow-')),
    'recorded from the start',
  );
  assert.ok(
    asked.some(a => a.startsWith('pull /data/local/tmp/friday-flow-')),
    'pulled the recording at the end',
  );
});
