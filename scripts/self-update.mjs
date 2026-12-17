// Friday's self-updater. Runs DETACHED from the server so it can replace it:
//   pull -> install -> test -> build -> kill old server -> start new server
// Any failure before the kill leaves the running server untouched. Active runs
// survive the swap: agent processes are detached and the new server reattaches.
// Usage: node scripts/self-update.mjs <serverPid>
import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOG = path.join(ROOT, 'data', 'update.log');
const serverPid = Number(process.argv[2]);

const log = msg => {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(LOG, line);
  } catch {
    /* logging is best effort */
  }
};

const step = (label, cmd) => {
  log(`${label}: ${cmd}`);
  execSync(cmd, { cwd: ROOT, stdio: ['ignore', 'ignore', 'ignore'], timeout: 10 * 60 * 1000 });
  log(`${label}: ok`);
};

try {
  fs.writeFileSync(LOG, '');
  log(`self-update started (server pid ${serverPid})`);
  step('pull', 'git pull origin main');
  step('install', 'npm install --no-audit --no-fund');
  step('test', 'npm test');
  step('build', 'npm run build');
} catch (err) {
  log(`FAILED before restart; the running server was not touched: ${err.message}`);
  process.exit(1);
}

try {
  log('stopping old server');
  try {
    process.kill(serverPid);
  } catch {
    log('old server was already gone');
  }
  await new Promise(r => setTimeout(r, 2500));
  log('starting new server');
  const out = fs.openSync(path.join(ROOT, 'data', 'server.log'), 'a');
  const errOut = fs.openSync(path.join(ROOT, 'data', 'server.err.log'), 'a');
  const child = spawn(process.execPath, ['--no-warnings', '--import', 'tsx', 'packages/server/src/index.ts'], {
    cwd: ROOT,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', out, errOut],
  });
  child.unref();
  log(`new server started (pid ${child.pid})`);
  process.exit(0);
} catch (err) {
  log(`FAILED during restart: ${err.message}. Start Friday manually with: npm start`);
  process.exit(1);
}
