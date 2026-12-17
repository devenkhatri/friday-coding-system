import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as android from './androidDevice.js';
import { AppStartError } from './appUnderTest.js';
import type { AndroidVerification } from './verification.js';

// The emulator service against stand-ins for the emulator and adb: what it
// asks of them to get a branch's build onto a booted device, and how it fails.

const FAKE_ADB = fileURLToPath(new URL('../test/fake-adb.mjs', import.meta.url));
const FAKE_EMULATOR = fileURLToPath(new URL('../test/fake-emulator.mjs', import.meta.url));
let dir = '';
const calls = () =>
  fs.existsSync(path.join(dir, 'adb.log'))
    ? fs
        .readFileSync(path.join(dir, 'adb.log'), 'utf8')
        .trim()
        .split('\n')
        .map(l => JSON.parse(l) as string[])
    : [];

const recipe = (over: Partial<AndroidVerification> = {}): AndroidVerification => ({
  kind: 'android',
  avd: 'Pixel_9_API_34',
  build: null,
  apk: 'build/app.apk',
  appId: 'com.example.app',
  wipe: false,
  login: null,
  timeoutSec: 20,
  ...over,
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-emu-'));
  fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'build', 'app.apk'), 'apk');
  process.env.FRIDAY_ADB = FAKE_ADB;
  process.env.FRIDAY_EMULATOR = FAKE_EMULATOR;
  process.env.FAKE_ADB_LOG = path.join(dir, 'adb.log');
  process.env.FAKE_EMULATOR_PID = path.join(dir, 'emulator.pid');
  process.env.FAKE_BOOT_AFTER = '2';
  process.env.FAKE_AVDS = 'Pixel_9_API_34,Pixel_4_XL';
});
afterEach(() => {
  for (const k of [
    'FRIDAY_ADB',
    'FRIDAY_EMULATOR',
    'FAKE_ADB_LOG',
    'FAKE_EMULATOR_PID',
    'FAKE_BOOT_AFTER',
    'FAKE_AVDS',
    'FAKE_EMULATOR_EXIT',
    'FAKE_INSTALL_FAILS',
  ])
    delete process.env[k];
  fs.rmSync(dir, { recursive: true, force: true });
});

test('boots the named emulator headless on a free console port, waits for Android, installs the build, and hands the stage the device', async () => {
  const notes: string[] = [];
  const dev = await android.start(recipe({ build: 'node -e "console.log(\'built\')"' }), {
    worktree: dir,
    label: 'run-1-verify',
    onNote: t => notes.push(t),
  });
  try {
    const asked = calls().map(c => c.join(' '));
    // The port is whichever even console port from 5554 up was free when the
    // test ran: a real emulator on this machine may already hold 5554, so the
    // test checks the shape and that the same serial reaches every consumer.
    assert.match(
      dev.serial,
      /^emulator-5(5[5-9][0-9]|6[0-8][0-9])$/,
      'an emulator serial on an even console port from 5554',
    );
    assert.equal(Number(dev.serial.slice('emulator-'.length)) % 2, 0, 'console ports are even');
    assert.deepEqual(
      {
        serial: dev.serial,
        kind: dev.kind,
        env: dev.env,
        polledUntilBooted: asked.filter(a => a.includes('getprop sys.boot_completed')).length,
        installed: asked.some(
          a => a.startsWith(`-s ${dev.serial} install -r -t `) && a.endsWith(path.join(dir, 'build', 'app.apk')),
        ),
        notes: notes.map(n => n.split(' ').slice(0, 3).join(' ')),
      },
      {
        serial: dev.serial,
        kind: 'android',
        env: { FRIDAY_APP_KIND: 'android', FRIDAY_DEVICE_SERIAL: dev.serial, FRIDAY_APP_ID: 'com.example.app' },
        polledUntilBooted: 2,
        installed: true,
        notes: ['Building the app:', 'Booting the emulator', 'Installing build/app.apk on'],
      },
    );
  } finally {
    await dev.stop();
  }
  assert.ok(
    calls().some(c => c.join(' ') === `-s ${dev.serial} emu kill`),
    'stop asks the emulator to quit through its console',
  );
}, 30_000);

test('an emulator this machine does not have is refused by name, with the ones it has', async () => {
  await assert.rejects(
    android.start(recipe({ avd: 'Nexus_One' }), { worktree: dir, label: 'x' }),
    (e: any) =>
      e instanceof AppStartError &&
      /no emulator named "Nexus_One"; this machine has: Pixel_9_API_34, Pixel_4_XL/.test(e.message),
  );
  assert.equal(calls().length, 0, 'nothing was started');
});

test('a missing APK after the build, an emulator that dies, and a failed install each fail before any agent is spent', async () => {
  await assert.rejects(
    android.start(recipe({ apk: 'build/missing.apk' }), { worktree: dir, label: 'x' }),
    /the APK is not there after the build: build\/missing.apk/,
  );

  process.env.FAKE_EMULATOR_EXIT = '1';
  await assert.rejects(
    android.start(recipe(), { worktree: dir, label: 'x' }),
    (e: any) =>
      e instanceof AppStartError && /emulator exited \(code 1\)/.test(e.message) && /no such AVD/.test(e.output),
  );
  delete process.env.FAKE_EMULATOR_EXIT;

  process.env.FAKE_INSTALL_FAILS = '1';
  await assert.rejects(
    android.start(recipe(), { worktree: dir, label: 'x' }),
    /installing the APK failed: .*INSTALL_FAILED_TEST_ONLY/,
  );
  assert.ok(
    calls().some(c => c.join(' ').endsWith('emu kill')),
    'a failed install still shuts the emulator down',
  );
}, 30_000);
