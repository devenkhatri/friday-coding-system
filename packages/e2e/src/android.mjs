import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// The mobile half of the flow helper: the same flow(name, body) shape as the
// web one, against an Android emulator instead of a browser. Everything goes
// through adb - the UI hierarchy to find things by text or id, input for taps
// and typing, screencap for the still after every step, screenrecord for the
// recording - so it needs nothing installed beyond the Android SDK, and runs
// on Windows, where Maestro does not.
//
//   export default async ({ flow }) => flow('Sign in and see the home screen', async ({ device, step }) => {
//     await device.launch();
//     await step('The sign-in screen shows', async () => { await device.waitFor({ text: 'Sign in' }); });
//     await step('Enter the email', async () => { await device.tap({ id: 'email' }); await device.type('jwal@friday.com'); });
//     await step('Sign in', async () => { await device.tap({ text: 'Sign in' }); await device.waitFor({ text: /Good (morning|evening)/ }); });
//   });

const IS_WIN = process.platform === 'win32';
const RECORD_LIMIT_SEC = 180; // screenrecord's own ceiling per file
const TYPE_CHUNK = 8; // characters per `input text`, so none are dropped

export function adbPath() {
  if (process.env.FRIDAY_ADB) return process.env.FRIDAY_ADB;
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  return sdk ? path.join(sdk, 'platform-tools', IS_WIN ? 'adb.exe' : 'adb') : 'adb';
}

// A test can point FRIDAY_ADB at a script; anything ending in .mjs or .js is
// run with node rather than executed directly.
function command(bin, args) {
  return /\.m?js$/.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
}

export function adb(serial, args, { binary = false, timeoutMs = 60_000 } = {}) {
  const [bin, all] = command(adbPath(), serial ? ['-s', serial, ...args] : args);
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      all,
      { encoding: binary ? 'buffer' : 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err)
          reject(
            new Error(
              `adb ${args.join(' ')} failed: ${String(stderr || stdout || err.message)
                .trim()
                .slice(0, 500)}`,
            ),
          );
        else resolve(stdout);
      },
    );
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const unescapeXml = s =>
  String(s)
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

// The nodes of a uiautomator dump, flat, with their centres.
export function parseHierarchy(xml) {
  const nodes = [];
  for (const m of String(xml).matchAll(/<node\b([^>]*?)\/?>/g)) {
    const attrs = {};
    for (const a of m[1].matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[a[1]] = unescapeXml(a[2]);
    const b = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(attrs.bounds ?? '');
    if (!b) continue;
    const [x1, y1, x2, y2] = b.slice(1).map(Number);
    nodes.push({
      text: attrs.text ?? '',
      id: attrs['resource-id'] ?? '',
      desc: attrs['content-desc'] ?? '',
      cls: attrs.class ?? '',
      clickable: attrs.clickable === 'true',
      bounds: { x1, y1, x2, y2 },
      center: { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) },
    });
  }
  return nodes;
}

const matches = (value, want) => (want instanceof RegExp ? want.test(value) : value === String(want));

// A selector is {text}, {id} (the tail of a resource-id, so "email" finds
// "com.app:id/email"), {desc}, or a mix; text and desc take a RegExp too.
export function findNode(nodes, sel) {
  if (sel && typeof sel === 'object' && 'x' in sel && 'y' in sel)
    return { center: { x: sel.x, y: sel.y }, text: '', id: '', desc: '' };
  return (
    nodes.find(
      n =>
        (sel.text === undefined || matches(n.text, sel.text)) &&
        (sel.desc === undefined || matches(n.desc, sel.desc)) &&
        (sel.id === undefined || n.id === sel.id || n.id.endsWith(`:id/${sel.id}`) || n.id.endsWith(`/${sel.id}`)),
    ) ?? null
  );
}

const describe = sel =>
  'x' in (sel ?? {})
    ? `(${sel.x}, ${sel.y})`
    : Object.entries(sel)
        .map(([k, v]) => `${k}=${v instanceof RegExp ? v : JSON.stringify(v)}`)
        .join(' ');

const KEYS = { back: 4, home: 3, enter: 66, tab: 61, delete: 67, escape: 111 };

export class Device {
  constructor(serial, appId) {
    this.serial = serial;
    this.appId = appId;
    this.recorder = null;
    this.remoteVideo = null;
  }

  shell(...args) {
    return adb(this.serial, ['shell', ...args]);
  }

  // Cold-launches the app through its launcher intent.
  async launch() {
    if (!this.appId) throw new Error("no app id: set FRIDAY_APP_ID (the project recipe's app id)");
    await this.shell('monkey', '-p', this.appId, '-c', 'android.intent.category.LAUNCHER', '1');
  }

  async stop() {
    if (this.appId) await this.shell('am', 'force-stop', this.appId).catch(() => {});
  }

  async dump() {
    const xml = await adb(this.serial, ['exec-out', 'uiautomator', 'dump', '/dev/tty'], { timeoutMs: 30_000 });
    return parseHierarchy(xml);
  }

  async find(sel) {
    return findNode(await this.dump(), sel);
  }

  async waitFor(sel, { timeout = 10_000 } = {}) {
    const until = Date.now() + timeout;
    let last = null;
    while (Date.now() < until) {
      last = await this.find(sel);
      if (last) return last;
      await sleep(500);
    }
    throw new Error(`waiting for ${describe(sel)} on screen: not found within ${timeout}ms`);
  }

  async tap(sel, opts) {
    const node = await this.waitFor(sel, opts);
    await this.shell('input', 'tap', String(node.center.x), String(node.center.y));
    return node;
  }

  // `input text` reads spaces as argument breaks and a few characters as shell
  // syntax; and an emulator drops characters from a long string sent at once,
  // so the text goes in short pieces with a breath between them.
  async type(text) {
    const raw = String(text);
    for (let i = 0; i < raw.length; i += TYPE_CHUNK) {
      const safe = raw
        .slice(i, i + TYPE_CHUNK)
        .replace(/([\\"'`$&|;<>()])/g, '\\$1')
        .replace(/ /g, '%s');
      await this.shell('input', 'text', safe);
      if (i + TYPE_CHUNK < raw.length) await new Promise(r => setTimeout(r, 40));
    }
  }

  async press(key) {
    const code = typeof key === 'number' ? key : KEYS[String(key).toLowerCase()];
    if (code == null) throw new Error(`unknown key "${key}"; use one of ${Object.keys(KEYS).join(', ')} or a keycode`);
    await this.shell('input', 'keyevent', String(code));
  }

  screencap() {
    return adb(this.serial, ['exec-out', 'screencap', '-p'], { binary: true, timeoutMs: 30_000 });
  }

  async screenshot(file) {
    fs.writeFileSync(file, await this.screencap());
  }

  // One screenrecord for the whole flow, capped by screenrecord itself. The
  // file goes under /data/local/tmp: the shell user can write there on every
  // Android, where the root of /sdcard is refused on newer ones.
  startRecording() {
    this.remoteVideo = `/data/local/tmp/friday-flow-${Date.now()}.mp4`;
    const [bin, all] = command(adbPath(), [
      '-s',
      this.serial,
      'shell',
      'screenrecord',
      '--time-limit',
      String(RECORD_LIMIT_SEC),
      this.remoteVideo,
    ]);
    this.recorder = spawn(bin, all, { stdio: 'ignore', windowsHide: true });
    this.recorder.on('error', () => {
      this.recorder = null;
    });
  }

  // Stops the recording and brings the file over. Resolves null when there is
  // nothing to pull: a missing recording is not a failed flow.
  async stopRecording(localFile) {
    if (!this.remoteVideo) return null;
    // SIGINT is what makes screenrecord finalize the file; the adb client on
    // Windows cannot forward it, so it is sent on the device itself, and the
    // adb process here ends once screenrecord has written the file out.
    const recorder = this.recorder;
    const ended = recorder
      ? new Promise(r => {
          recorder.once('close', r);
          recorder.once('exit', r);
        })
      : Promise.resolve();
    await this.shell('kill', '-INT', '$(pidof screenrecord)').catch(() => {});
    if (recorder && recorder.exitCode == null) await this.shell('pkill', '-INT', 'screenrecord').catch(() => {});
    await Promise.race([ended, sleep(10_000)]);
    if (recorder && recorder.exitCode == null) {
      try {
        recorder.kill();
      } catch {
        /* already gone */
      }
    }
    this.recorder = null;
    try {
      await adb(this.serial, ['pull', this.remoteVideo, localFile], { timeoutMs: 120_000 });
      await this.shell('rm', this.remoteVideo).catch(() => {});
      return fs.existsSync(localFile) && fs.statSync(localFile).size > 0 ? localFile : null;
    } catch {
      return null;
    } finally {
      this.remoteVideo = null;
    }
  }
}
