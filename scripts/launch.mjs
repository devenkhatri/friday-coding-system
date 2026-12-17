// Friday's launcher: the thing behind the desktop shortcut.
//   - server already running -> just open the app in the browser
//   - otherwise -> first-run safety (install deps / build if missing),
//     start the server detached, wait for health, open the browser
// Works on Windows, macOS, and Linux; the platform wrappers only differ in
// how they run this file hidden.
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.FRIDAY_PORT || 4520);
const URL = `http://localhost:${PORT}`;

const log = m => console.log(`[friday] ${m}`);

async function healthy() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32')
      spawn('cmd', ['/c', 'start', '""', url], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    log(`open ${url} in your browser`);
  }
}

if (await healthy()) {
  log('Friday is already running.');
  openBrowser(URL);
  process.exit(0);
}

// First-run safety nets: a fresh clone launched directly still works.
if (!fs.existsSync(path.join(ROOT, 'node_modules'))) {
  log('installing dependencies (first run, this can take a minute)...');
  execSync('npm install --no-audit --no-fund', { cwd: ROOT, stdio: 'inherit' });
}
if (!fs.existsSync(path.join(ROOT, 'packages', 'web', 'dist', 'index.html'))) {
  log('building the web app (first run)...');
  execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
}

log('starting the Friday server...');
fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
const out = fs.openSync(path.join(ROOT, 'data', 'server.log'), 'a');
const err = fs.openSync(path.join(ROOT, 'data', 'server.err.log'), 'a');
const child = spawn(process.execPath, ['--no-warnings', '--import', 'tsx', 'packages/server/src/index.ts'], {
  cwd: ROOT,
  detached: true,
  windowsHide: true,
  stdio: ['ignore', out, err],
});
child.unref();

for (let i = 0; i < 40; i++) {
  await new Promise(r => setTimeout(r, 1000));
  if (await healthy()) {
    log(`Friday is up at ${URL}`);
    openBrowser(URL);
    process.exit(0);
  }
}
log(`the server did not come up in time; check ${path.join(ROOT, 'data', 'server.err.log')}`);
process.exit(1);
