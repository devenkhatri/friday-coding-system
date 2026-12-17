// A stand-in for adb, for the Android driver's tests. Answers the handful of
// commands the driver uses with a fixed screen - a sign-in form - and appends
// every invocation to FAKE_ADB_LOG so a test can see what was asked.
import fs from 'node:fs';

const args = process.argv.slice(2);
const log = process.env.FAKE_ADB_LOG;
if (log) fs.appendFileSync(log, JSON.stringify(args) + '\n');

// Two screens: the sign-in form, then (once "Sign in" was tapped) the home screen.
const state = process.env.FAKE_ADB_STATE;
const signedIn = () => state && fs.existsSync(state);

const SIGN_IN = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
<node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" clickable="false" bounds="[0,0][1080,2400]">
  <node index="0" text="Welcome back" resource-id="com.example.app:id/title" class="android.widget.TextView" content-desc="" clickable="false" bounds="[120,300][960,380]" />
  <node index="1" text="" resource-id="com.example.app:id/email" class="android.widget.EditText" content-desc="Email" clickable="true" bounds="[120,500][960,600]" />
  <node index="2" text="Sign in" resource-id="com.example.app:id/submit" class="android.widget.Button" content-desc="" clickable="true" bounds="[120,700][960,800]" />
</node></hierarchy>`;
const HOME = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
<node index="0" text="Good evening, Jwal" resource-id="com.example.app:id/greeting" class="android.widget.TextView" content-desc="" clickable="false" bounds="[120,300][960,380]" />
</hierarchy>`;

// A 1x1 PNG, enough for "a still was taken".
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const rest = args[0] === '-s' ? args.slice(2) : args;
const [cmd, ...a] = rest;

if (cmd === 'exec-out' && a[0] === 'uiautomator') {
  process.stdout.write(signedIn() ? HOME : SIGN_IN);
  process.exit(0);
}
if (cmd === 'exec-out' && a[0] === 'screencap') {
  process.stdout.write(PNG);
  process.exit(0);
}
if (cmd === 'shell' && a[0] === 'input' && a[1] === 'tap') {
  // Tapping inside the Sign in button signs in.
  const [x, y] = [Number(a[2]), Number(a[3])];
  if (state && x >= 120 && x <= 960 && y >= 700 && y <= 800) fs.writeFileSync(state, 'yes');
  process.exit(0);
}
if (cmd === 'shell' && a[0] === 'screenrecord') {
  setTimeout(() => process.exit(0), 60_000);
} else if (cmd === 'pull') {
  fs.writeFileSync(a[1], 'fake-mp4');
  process.exit(0);
} else if (cmd === 'shell' && a[0] === 'getprop') {
  process.stdout.write('1\n');
  process.exit(0);
} else if (cmd === 'devices') {
  process.stdout.write('List of devices attached\nemulator-5554\tdevice\n');
  process.exit(0);
} else if (cmd === 'shell' || cmd === 'install' || cmd === 'wait-for-device' || cmd === 'emu') {
  process.exit(0);
} else {
  process.stderr.write(`fake adb: unhandled ${args.join(' ')}\n`);
  process.exit(1);
}
