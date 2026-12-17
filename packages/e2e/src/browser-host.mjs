/* global document, window -- the page-side functions below run in the browser, not here */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { chromium } from 'playwright';

// The browser as a host on the same JSON-lines protocol as the Windows host
// (packages/computer/src/protocol.ts): one request { id, op, args } per stdin
// line, one reply { id, ok, result | error } per stdout line, a ready line first.
//
// It is driven by roles and names, never coordinates: Playwright's locators are
// deterministic and the accessibility snapshot is what the model reads. One
// Friday-owned persistent profile, launched headed (the person can watch), with
// Chrome when installed and the bundled Chromium otherwise. The browser starts
// on the first op that needs a page and is closed when stdin ends.
//
// Env: FRIDAY_BROWSER_PROFILE and FRIDAY_DOWNLOADS (required),
// FRIDAY_BROWSER_HEADLESS=1 (tests), FRIDAY_BROWSER_CHANNEL (default chrome;
// empty or "bundled" means the bundled Chromium).

const PROFILE = process.env.FRIDAY_BROWSER_PROFILE;
const DOWNLOADS = process.env.FRIDAY_DOWNLOADS;
const HEADLESS = process.env.FRIDAY_BROWSER_HEADLESS === '1';
const CHANNEL = process.env.FRIDAY_BROWSER_CHANNEL ?? 'chrome';
const MAX_EDGE = 1568;
const FIND_ROLES = ['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'menuitem', 'tab', 'heading'];

const KEYS = {
  ctrl: 'Control',
  control: 'Control',
  alt: 'Alt',
  shift: 'Shift',
  win: 'Meta',
  meta: 'Meta',
  cmd: 'Meta',
  enter: 'Enter',
  return: 'Enter',
  esc: 'Escape',
  escape: 'Escape',
  tab: 'Tab',
  space: 'Space',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
};

function mapKeys(keys) {
  return String(keys)
    .split('+')
    .map(k => k.trim())
    .filter(Boolean)
    .map(k => KEYS[k.toLowerCase()] ?? k)
    .join('+');
}

const truncate = (s, max) => (s.length > max ? s.slice(0, max) : s);

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function fail(message) {
  throw new Error(message);
}

let context = null;
let launching = null;
let current = null;

async function launch() {
  if (!PROFILE || !DOWNLOADS) fail('FRIDAY_BROWSER_PROFILE and FRIDAY_DOWNLOADS are required');
  fs.mkdirSync(PROFILE, { recursive: true });
  fs.mkdirSync(DOWNLOADS, { recursive: true });
  const base = {
    headless: HEADLESS,
    viewport: HEADLESS ? { width: 1280, height: 800 } : null,
    // Tests only: a high-density screen, to prove screenshots stay bounded and honest.
    ...(process.env.FRIDAY_BROWSER_DPR ? { deviceScaleFactor: Number(process.env.FRIDAY_BROWSER_DPR) } : {}),
    acceptDownloads: true,
    // Playwright leaves GUID-named temp copies in downloadsPath; keep them out of the person's folder.
    downloadsPath: fs.mkdtempSync(path.join(os.tmpdir(), 'friday-browser-dl-')),
    args: ['--disable-dev-shm-usage'],
  };
  const useChannel = CHANNEL && CHANNEL !== 'bundled';
  let ctx;
  try {
    ctx = await chromium.launchPersistentContext(PROFILE, useChannel ? { ...base, channel: CHANNEL } : base);
  } catch (err) {
    if (!useChannel) throw err;
    ctx = await chromium.launchPersistentContext(PROFILE, base);
  }
  ctx.on('page', p => {
    current = p;
  });
  ctx.on('close', () => {
    context = null;
    current = null;
  });
  context = ctx;
  current = ctx.pages()[0] ?? null;
  return ctx;
}

async function ensurePage() {
  if (!context) {
    launching ??= launch().finally(() => {
      launching = null;
    });
    await launching;
  }
  const pages = context.pages();
  if (!current || current.isClosed()) current = pages[pages.length - 1] ?? (await context.newPage());
  return current;
}

const pageInfo = async page => ({ title: await page.title(), url: page.url() });

function normalizeUrl(raw) {
  const url = String(raw ?? '').trim();
  if (!url) fail('url is required');
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  // "localhost:3000" is a host and port, not a scheme.
  const hostAndPort = /^[^/?#]+:\d+([/?#]|$)/.test(url);
  if (scheme && !hostAndPort) {
    const name = scheme[1].toLowerCase();
    if (name === 'javascript' || name === 'file') fail(`refused: ${name}: addresses are not opened`);
    return url;
  }
  const bare = url.replace(/^\/\//, '');
  const host = bare.split(/[/?#]/)[0].toLowerCase();
  const local = host === 'localhost' || host.startsWith('localhost:') || /:\d+$/.test(host);
  return `${local ? 'http' : 'https'}://${bare}`;
}

// The page's idea of a control's name, for matches.
const describeElement = el => {
  const label = el.labels && el.labels[0] ? el.labels[0].innerText : '';
  return (
    el.getAttribute('aria-label') ||
    label ||
    el.value ||
    el.getAttribute('placeholder') ||
    el.innerText ||
    el.getAttribute('title') ||
    el.textContent ||
    ''
  )
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 200);
};

const byRole = (page, role, name) => page.getByRole(role, { name, exact: false });

async function find(page, { text, role }) {
  if (!text) fail('text is required');
  const matches = [];
  const seen = new Set();
  const add = (r, name, i) => {
    const key = `${r}:${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    matches.push({ ref: `${r}:${name}:${i}`, role: r, name });
  };
  // With no role, the role passes and the text pass each get at most half of the 20.
  const cap = role ? 20 : 10;
  for (const r of role ? [role] : FIND_ROLES) {
    const loc = byRole(page, r, text);
    const count = Math.min(await loc.count(), cap);
    for (let i = 0; i < count && matches.length < cap; i++) add(r, await loc.nth(i).evaluate(describeElement), i);
  }
  if (!role) {
    const named = new Set(matches.map(m => m.name));
    const loc = page.getByText(text);
    const count = Math.min(await loc.count(), 20);
    let texts = 0;
    for (let i = 0; i < count && texts < 10 && matches.length < 20; i++) {
      const name = await loc.nth(i).evaluate(describeElement);
      if (named.has(name)) continue;
      add('text', name, i);
      texts++;
    }
  }
  return { matches };
}

async function click(page, { role, name, nth }) {
  if (!name) fail('name is required');
  let loc = byRole(page, role ?? 'button', name);
  if ((await loc.count()) === 0) loc = page.getByText(name);
  await loc.nth(nth ?? 0).click({ timeout: 10_000 });
  await page.waitForTimeout(300);
  return { ok: true, ...(await pageInfo(page)) };
}

async function type(page, { name, role, text, submit }) {
  let loc;
  if (name) {
    loc = byRole(page, role ?? 'textbox', name);
    if ((await loc.count()) === 0) loc = page.getByLabel(name);
  } else {
    loc = page.locator(':focus');
  }
  await loc.first().fill(String(text ?? ''), { timeout: 10_000 });
  if (submit) await page.keyboard.press('Enter');
  return { ok: true };
}

// Runs in the page.
function focusedInfo() {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return { role: '', name: '' };
  const tag = el.tagName.toLowerCase();
  const kind = (el.getAttribute('type') || 'text').toLowerCase();
  let role = el.getAttribute('role') || '';
  if (!role) {
    if (tag === 'a') role = 'link';
    else if (tag === 'button') role = 'button';
    else if (tag === 'select') role = 'combobox';
    else if (tag === 'textarea') role = 'textbox';
    else if (/^h[1-6]$/.test(tag)) role = 'heading';
    else if (tag === 'input') {
      if (kind === 'checkbox' || kind === 'radio') role = kind;
      else if (['button', 'submit', 'reset', 'image'].includes(kind)) role = 'button';
      else role = 'textbox';
    } else role = tag;
  }
  const label = el.labels && el.labels[0] ? el.labels[0].innerText : '';
  const name = (el.getAttribute('aria-label') || label || el.value || el.innerText || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 200);
  return { role, name };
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
  fail('could not read the screenshot size');
}

async function viewportShot(page, w, h, scale) {
  const cdp = await context.newCDPSession(page);
  try {
    const r = await cdp.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 70,
      clip: { x: 0, y: 0, width: w, height: h, scale },
    });
    return Buffer.from(r.data, 'base64');
  } finally {
    await cdp.detach().catch(() => {});
  }
}

// A viewport JPEG whose long edge is at most MAX_EDGE. Normally the image is in CSS pixels
// whatever the screen density (scale: 'css'); a viewport larger than the cap is shrunk by the
// browser, and the size and scale reported are read from the image itself, not assumed.
async function shot(page) {
  const view = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  let buf;
  if (Math.max(view.w, view.h) <= MAX_EDGE) {
    buf = await page.screenshot({ type: 'jpeg', quality: 70, scale: 'css' });
  } else {
    let scale = MAX_EDGE / Math.max(view.w, view.h);
    buf = await viewportShot(page, view.w, view.h, scale);
    // Screen density can multiply the output of a clip scale; shrink again by what was overshot.
    const got = jpegSize(buf);
    const long = Math.max(got.width, got.height);
    if (long > MAX_EDGE) buf = await viewportShot(page, view.w, view.h, (scale * MAX_EDGE) / long);
  }
  const size = jpegSize(buf);
  return {
    data: buf.toString('base64'),
    mediaType: 'image/jpeg',
    width: size.width,
    height: size.height,
    scale: size.width / view.w,
  };
}

function uniquePath(dir, file) {
  const safe = path.basename(file) || 'download';
  const ext = path.extname(safe);
  const stem = safe.slice(0, safe.length - ext.length);
  let candidate = path.join(dir, safe);
  for (let n = 1; fs.existsSync(candidate); n++) candidate = path.join(dir, `${stem} (${n})${ext}`);
  return candidate;
}

async function download(page, { role, name }) {
  if (!name) fail('name is required');
  let loc = byRole(page, role ?? 'link', name);
  if ((await loc.count()) === 0) loc = page.getByText(name);
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30_000 }), loc.first().click()]);
  fs.mkdirSync(DOWNLOADS, { recursive: true });
  const target = uniquePath(DOWNLOADS, dl.suggestedFilename());
  await dl.saveAs(target);
  return { path: target, size: fs.statSync(target).size };
}

async function tabs() {
  const page = await ensurePage();
  const list = [];
  const pages = context.pages();
  for (let i = 0; i < pages.length; i++) {
    list.push({ index: i, title: await pages[i].title(), url: pages[i].url(), active: pages[i] === page });
  }
  return { tabs: list };
}

const OPS = {
  ping: async () => ({ ok: true, launched: context !== null }),
  release: async () => ({ ok: true }),
  'browser.open': async args => {
    const page = await ensurePage();
    await page.goto(normalizeUrl(args.url), { waitUntil: 'domcontentloaded', timeout: 30_000 });
    return pageInfo(page);
  },
  'browser.read': async args => {
    const page = await ensurePage();
    const snapshot = ((await page.locator('body').ariaSnapshot()) || '').trim();
    return { ...(await pageInfo(page)), snapshot: truncate(snapshot || '(empty page)', args.max ?? 12000) };
  },
  'browser.text': async args => {
    const page = await ensurePage();
    const text = await page.evaluate(() => document.body?.innerText ?? '');
    return { text: truncate(text, args.max ?? 8000) };
  },
  'browser.find': async args => find(await ensurePage(), args),
  'browser.click': async args => click(await ensurePage(), args),
  'browser.type': async args => type(await ensurePage(), args),
  'browser.press': async args => {
    const keys = mapKeys(args.keys);
    if (!keys) fail('keys is required');
    await (await ensurePage()).keyboard.press(keys);
    return { ok: true };
  },
  'browser.focused': async () => (await ensurePage()).evaluate(focusedInfo),
  'browser.scroll': async args => {
    const page = await ensurePage();
    // The wheel acts where the pointer is, so put it over the middle of the page first.
    const view =
      page.viewportSize() ?? (await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })));
    await page.mouse.move(view.width / 2, view.height / 2);
    await page.mouse.wheel(0, Number(args.dy ?? 0) * 100);
    return { ok: true };
  },
  'browser.back': async () => {
    const page = await ensurePage();
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30_000 });
    return pageInfo(page);
  },
  'browser.tabs': tabs,
  'browser.tab': async args => {
    await ensurePage();
    const page = context.pages()[Number(args.index)];
    if (!page) fail(`no tab ${args.index}`);
    await page.bringToFront();
    current = page;
    return pageInfo(page);
  },
  'browser.shot': async () => shot(await ensurePage()),
  'browser.download': async args => download(await ensurePage(), args),
};

async function handle(line) {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  try {
    const fn = OPS[req.op];
    if (!fn) fail(`unknown op: ${req.op}`);
    send({ id: req.id, ok: true, result: await fn(req.args ?? {}) });
  } catch (err) {
    send({ id: req.id, ok: false, error: String(err?.message ?? err).split('\n')[0] });
  }
}

async function main() {
  send({ event: 'ready', platform: 'browser', displays: [] });
  // One op at a time: they share one page.
  let queue = Promise.resolve();
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', line => {
    queue = queue.then(() => handle(line));
  });
  await new Promise(resolve => rl.on('close', resolve));
  await queue;
  try {
    await context?.close();
  } catch {
    /* already gone */
  }
  process.exit(0);
}

main();
