import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { browserInstalled } from '../src/index.mjs';

// The real browser host, headless, against a page served from this process.

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'browser-host.mjs');
const browser = await browserInstalled();
if (!browser.ok) console.log('browser-host test skipped: chromium is not installed (npx playwright install chromium)');

const PAGE = `<!doctype html><html><head><title>Fixture</title></head><body>
<h1>Welcome</h1>
<a href="/other">Other page</a>
<label for="n">Name</label><input id="n" type="text">
<button id="b" onclick="document.getElementById('out').textContent='Thanks, '+document.getElementById('n').value">Submit</button>
<p id="out"></p>
<a href="/file.txt" download>Get file</a>
<div style="height:3000px"></div>
</body></html>`;

function serve() {
  const server = http.createServer((req, res) => {
    if (req.url === '/file.txt') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="file.txt"' });
      res.end('hello download');
    } else {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE);
    }
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// Starts the host, hands the body `{ url, downloads, op, ok }`, then ends stdin and checks the exit code.
async function session(env, body) {
  const server = await serve();
  const url = `http://127.0.0.1:${server.address().port}/`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-browser-'));
  const downloads = path.join(dir, 'downloads');
  const child = spawn(process.execPath, [SCRIPT], {
    env: {
      ...process.env,
      FRIDAY_BROWSER_PROFILE: path.join(dir, 'profile'),
      FRIDAY_DOWNLOADS: downloads,
      FRIDAY_BROWSER_HEADLESS: '1',
      FRIDAY_BROWSER_CHANNEL: 'bundled',
      ...env,
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value);
  let id = 0;
  const op = async (name, args = {}) => {
    child.stdin.write(JSON.stringify({ id: ++id, op: name, args }) + '\n');
    const reply = await next();
    assert.equal(reply.id, id);
    return reply;
  };
  const ok = async (name, args) => {
    const reply = await op(name, args);
    assert.equal(reply.ok, true, `${name}: ${reply.error}`);
    return reply.result;
  };

  let failure;
  try {
    assert.deepEqual(await next(), { event: 'ready', platform: 'browser', displays: [] });
    await body({ url, downloads, op, ok });
  } catch (err) {
    failure = err;
  }
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 30_000);
  const code = await exited;
  clearTimeout(timer);
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  if (failure) throw failure;
  assert.equal(code, 0);
}

// Width and height from a JPEG's start-of-frame marker.
function jpegSize(buf) {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  throw new Error('no JPEG frame header');
}

test('browser host drives a page by roles and names', { skip: !browser.ok, timeout: 120_000 }, async () => {
  await session({}, async ({ url, downloads, op, ok }) => {
    assert.deepEqual(await ok('ping'), { ok: true, launched: false });
    const opened = await ok('browser.open', { url });
    assert.equal(opened.title, 'Fixture');
    assert.equal(opened.url, url);
    assert.deepEqual(await ok('ping'), { ok: true, launched: true });

    const read = await ok('browser.read');
    assert.match(read.snapshot, /heading "Welcome"/);
    assert.match(read.snapshot, /button "Submit"/);
    assert.equal((await ok('browser.read', { max: 20 })).snapshot.length, 20);

    const found = await ok('browser.find', { text: 'Submit' });
    assert.ok(found.matches.some(m => m.role === 'button' && m.name === 'Submit'));
    assert.equal(new Set(found.matches.map(m => `${m.role}:${m.name}`)).size, found.matches.length);
    assert.deepEqual((await ok('browser.find', { text: 'no such thing' })).matches, []);

    await ok('browser.type', { name: 'Name', text: 'Ada' });
    const clicked = await ok('browser.click', { name: 'Submit' });
    assert.equal(clicked.ok, true);
    assert.match((await ok('browser.text')).text, /Thanks, Ada/);

    await ok('browser.press', { keys: 'tab' });
    const focused = await ok('browser.focused');
    assert.equal(typeof focused.role, 'string');
    assert.equal(typeof focused.name, 'string');

    const scrollBefore = await ok('browser.scroll', { dy: 0 });
    assert.equal(scrollBefore.ok, true);
    await ok('browser.scroll', { dy: 3 });

    const shot = await ok('browser.shot');
    assert.equal(shot.mediaType, 'image/jpeg');
    const bytes = Buffer.from(shot.data, 'base64');
    assert.equal(bytes.subarray(0, 2).toString('hex'), 'ffd8');
    assert.ok(shot.width > 0 && shot.width <= 1568);
    assert.deepEqual(jpegSize(bytes), { width: shot.width, height: shot.height });

    const tabs = await ok('browser.tabs');
    assert.equal(tabs.tabs.length, 1);
    assert.equal(tabs.tabs[0].active, true);
    assert.equal((await ok('browser.tab', { index: 0 })).title, 'Fixture');

    const downloaded = await ok('browser.download', { name: 'Get file' });
    assert.equal(downloaded.path, path.join(downloads, 'file.txt'));
    assert.equal(fs.readFileSync(downloaded.path, 'utf8'), 'hello download');
    const again = await ok('browser.download', { name: 'Get file' });
    assert.equal(path.basename(again.path), 'file (1).txt');
    // Only the saved copies: no temp files left in the person's folder.
    assert.deepEqual(fs.readdirSync(downloads).sort(), ['file (1).txt', 'file.txt']);

    await ok('browser.click', { role: 'link', name: 'Other page' });
    assert.equal((await ok('browser.back')).url, url);

    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd']) {
      const refused = await op('browser.open', { url: bad });
      assert.equal(refused.ok, false);
      assert.match(refused.error, /refused/);
    }
    const bare = await op('browser.open', { url: '127.0.0.1:1' });
    assert.equal(bare.ok, false);
    assert.match(bare.error, /http:\/\/127\.0\.0\.1:1/);

    assert.deepEqual(await ok('release'), { ok: true });
    const unknown = await op('browser.nope');
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /unknown op/);
    assert.equal((await op('browser.click', { name: 'Nonexistent control' })).ok, false);
  });
});

test('browser shot stays bounded and honest on a dense screen', { skip: !browser.ok, timeout: 120_000 }, async () => {
  await session({ FRIDAY_BROWSER_DPR: '2' }, async ({ url, ok }) => {
    await ok('browser.open', { url });
    const shot = await ok('browser.shot');
    const size = jpegSize(Buffer.from(shot.data, 'base64'));
    assert.ok(shot.width <= 1568 && shot.height <= 1568);
    assert.equal(shot.width, size.width);
    assert.equal(shot.height, size.height);
    assert.equal(shot.scale, shot.width / 1280);
  });
});

test('browser host answers ready and exits 0 without ever launching a browser', async () => {
  const child = spawn(process.execPath, [SCRIPT], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env } });
  const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
  const first = await new Promise(resolve =>
    child.stdout.once('data', d => resolve(JSON.parse(String(d).split('\n')[0]))),
  );
  assert.equal(first.event, 'ready');
  child.stdin.end();
  assert.equal(await exited, 0);
});
