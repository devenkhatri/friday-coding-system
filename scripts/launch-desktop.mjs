// Starts Friday as the desktop app from this checkout, against this checkout's
// data (data/friday.db), not the installer's separate copy:
//   - server already running on the port -> just open the app window
//   - otherwise start the server detached (same as scripts/launch.mjs), wait for
//     health, then open the app window
// Used by the "Friday" desktop shortcut that scripts/make-desktop-shortcut.ps1 creates.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.FRIDAY_PORT || 4520);
const log = m => console.log(`[friday] ${m}`);

const healthy = () =>
  new Promise(resolve => {
    const req = http.get(`http://localhost:${PORT}/api/health`, res => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1500, () => {
      req.destroy();
      resolve(false);
    });
  });

if (!(await healthy())) {
  log('starting the Friday server...');
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  const out = fs.openSync(path.join(ROOT, 'data', 'server.log'), 'a');
  const err = fs.openSync(path.join(ROOT, 'data', 'server.err.log'), 'a');
  const server = spawn(process.execPath, ['--no-warnings', '--import', 'tsx', 'packages/server/src/index.ts'], {
    cwd: ROOT,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', out, err],
  });
  server.unref();
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise(r => setTimeout(r, 1000));
    up = await healthy();
  }
  if (!up) {
    log('the server did not start; see data/server.err.log');
    process.exit(1);
  }
}

// The shell must run as Electron, never as plain Node (some editors export this).
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const electron = path.join(
  ROOT,
  'node_modules',
  'electron',
  'dist',
  process.platform === 'win32' ? 'electron.exe' : 'electron',
);
if (!fs.existsSync(electron)) {
  log('Electron is not installed; run npm install first');
  process.exit(1);
}
const desktopDist = path.join(ROOT, 'packages', 'desktop', 'dist', 'main.js');
if (!fs.existsSync(desktopDist)) {
  log('the desktop shell is not built; run: npm run build -w @friday/desktop');
  process.exit(1);
}
const app = spawn(electron, [path.join(ROOT, 'packages', 'desktop')], {
  cwd: ROOT,
  env,
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
});
app.unref();
log('Friday desktop app launched');
