import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeVersion, claudeAuthStatus } from './claude.js';
import * as mcp from './mcp.js';
import { parseAuthStatus } from './ghcli.js';
import { allVideoRepos, nodeMeetsVideoEngine, workspacesNeedingSetup } from './videoRepo.js';
import { nowIso } from '../util.js';
import type { Check, DoctorReport } from '@friday/shared';

export type { Check, DoctorReport };

function tryCmd(cmd: string, args: string[]): string | null {
  try {
    const res = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });
    if (res.status === 0) return (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0];
    return null;
  } catch {
    return null;
  }
}

export function runDoctor(): { ok: boolean; checks: Check[] } {
  const checks: Check[] = [];

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push({
    id: 'node',
    label: 'Node.js',
    group: 'agents',
    required: true,
    ok: nodeMajor >= 22,
    detail: `v${process.versions.node}`,
    hint: nodeMajor >= 22 ? '' : 'Friday needs Node 22 or newer. Reinstall Friday to update it.',
  });

  const gitV = tryCmd('git', ['--version']);
  checks.push({
    id: 'git',
    label: 'Git',
    group: 'agents',
    required: true,
    ok: !!gitV,
    detail: gitV ?? 'Not installed',
    hint: gitV ? '' : 'Friday uses Git to save the changes agents make. Press Install to add it.',
    fix: gitV ? undefined : 'install-git',
  });

  // The machine-wide identity, the same one the form on the Health page writes; a
  // repository's own override is that repository's business, not this row's.
  const name = tryCmd('git', ['config', '--global', '--get', 'user.name']);
  const email = tryCmd('git', ['config', '--global', '--get', 'user.email']);
  checks.push({
    id: 'git-identity',
    label: 'Your name on commits',
    group: 'agents',
    required: true,
    ok: !!(name && email),
    detail: name && email ? `${name} <${email}>` : 'Not set',
    hint: name && email ? '' : 'Every change an agent saves carries a name and email. Enter yours below.',
  });

  // Whether anyone is signed in, not just whether the binary runs: an install
  // with nobody logged in used to read as healthy until an agent's first run
  // failed on it.
  const claudeAuth = claudeAuthStatus();
  const claudeV = claudeAuth.installed ? claudeVersion() : null;
  let claudeDetail: string;
  let claudeHint: string;
  if (!claudeAuth.installed) {
    claudeDetail = 'Not installed';
    claudeHint = 'Claude Code is the program that runs the agents. Press Install to add it.';
  } else if (!claudeAuth.loggedIn) {
    claudeDetail = claudeV ? `Installed, not signed in (${claudeV})` : 'Installed, not signed in';
    claudeHint = 'Agents run on this Claude account. Press Sign in to connect it.';
  } else {
    const who = claudeAuth.email ? `Signed in as ${claudeAuth.email}` : 'Signed in';
    claudeDetail = claudeV ? `${who} (${claudeV})` : who;
    claudeHint = 'Agents run on this account. Sign in again to switch to another one.';
  }
  checks.push({
    id: 'claude',
    label: 'Claude account',
    group: 'agents',
    required: true,
    ok: claudeAuth.loggedIn,
    detail: claudeDetail,
    hint: claudeHint,
    fix: claudeAuth.installed ? 'sign-in-claude' : 'install-claude',
    // Offered whenever the CLI is present, whether or not anyone is signed in:
    // an outdated version is a stale-binary problem, unrelated to auth, and
    // `claude update` runs (and reports "already up to date") regardless.
    update: claudeAuth.installed ? 'update-claude' : undefined,
  });

  const ghV = tryCmd('gh', ['--version']);
  let ghAuthed = false;
  let ghDetail = 'Not installed';
  let ghAccounts: string[] = [];
  if (ghV) {
    const res = spawnSync('gh', ['auth', 'status'], { encoding: 'utf8', windowsHide: true });
    ghAuthed = res.status === 0;
    const parsed = parseAuthStatus((res.stderr ?? '') + (res.stdout ?? ''));
    ghAccounts = parsed.map(a => a.login);
    const active = parsed.find(a => a.active)?.login;
    // Several accounts is normal and useful here, since each project chooses which
    // one it acts as, so name them all rather than only the one gh has active.
    ghDetail = !ghAuthed
      ? 'Installed, not signed in'
      : parsed.length > 1
        ? `${parsed.length} accounts: ${ghAccounts.join(', ')}${active ? ` (active: ${active})` : ''}`
        : active
          ? `Signed in as ${active}`
          : 'Signed in';
  }
  checks.push({
    id: 'gh',
    label: 'GitHub account',
    group: 'github',
    required: false,
    ok: !!ghV && ghAuthed,
    detail: ghDetail,
    hint:
      ghV && ghAuthed
        ? ghAccounts.length > 1
          ? 'Each project chooses which of these it pushes and opens pull requests as, in Project settings.'
          : 'Used to push and open pull requests. Sign in again to add a second account for projects to choose from.'
        : ghV
          ? 'Sign in so Friday can push changes and open pull requests for you.'
          : "GitHub's helper program lets Friday push changes and open pull requests. Press Install to add it.",
    fix: ghV ? 'sign-in-github' : 'install-gh',
  });

  // The browser engine the flow helper drives - for a web app, and for a
  // desktop app it attaches to. Optional: only a workflow with a verify stage
  // needs it, only for those two kinds of product, and the stage says so when
  // it is missing.
  const e2e = spawnSync(process.execPath, [E2E_BIN, 'doctor'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
  const e2eOk = e2e.status === 0;
  checks.push({
    id: 'browser',
    label: 'Browser engine for web and desktop apps',
    group: 'verification',
    required: false,
    ok: e2eOk,
    // Where the browser lives is a path only an engineer reads; the row says whether it is there.
    detail: e2eOk ? 'Installed' : 'Not installed',
    hint: e2eOk
      ? ''
      : 'Verification stages drive a web or desktop app through this browser engine and record what they see. A product checked another way does not need it. Press Install to add it.',
    fix: e2eOk ? undefined : 'install-browser',
  });

  // The video workspaces (docs/video-plan.md): shown only once a project has
  // one, ready when its dependencies and the Remotion browser are downloaded.
  const videoRepos = allVideoRepos();
  if (videoRepos.length) {
    const pending = workspacesNeedingSetup();
    const nodeOk = nodeMeetsVideoEngine();
    checks.push({
      id: 'video_render',
      label: 'Video rendering',
      group: 'verification',
      required: false,
      ok: nodeOk && pending.length === 0,
      detail: !nodeOk
        ? `Node v${process.versions.node} is too old`
        : pending.length
          ? `${pending.length} video workspace${pending.length === 1 ? '' : 's'} not set up`
          : 'Ready',
      hint: !nodeOk
        ? 'Rendering a video needs Node 22.18 or newer. Update Node, then restart Friday.'
        : pending.length
          ? 'Video tasks render through a small workspace Friday keeps per project. Press Install to download what it needs so the first render does not stall.'
          : '',
      fix: nodeOk && pending.length ? 'video_render' : undefined,
    });
  }

  // The emulator a verify stage boots for an Android product. Optional, and only as good
  // as the SDK on this machine: adb, the emulator, and at least one AVD.
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? '';
  const adbExe = sdk ? path.join(sdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb') : 'adb';
  const emuExe = sdk
    ? path.join(sdk, 'emulator', process.platform === 'win32' ? 'emulator.exe' : 'emulator')
    : 'emulator';
  const adbV = tryCmd(adbExe, ['version']);
  const avds = adbV ? (tryAll(emuExe, ['-list-avds']) ?? []).filter(l => l && !l.startsWith('INFO')) : [];
  checks.push({
    id: 'android',
    label: 'Phone emulator',
    group: 'verification',
    required: false,
    ok: !!adbV && avds.length > 0,
    detail: !adbV
      ? 'Android Studio not found'
      : avds.length
        ? `${avds.length} emulator${avds.length === 1 ? '' : 's'}: ${avds.join(', ')}`
        : 'Android Studio found, no emulator created yet',
    hint:
      adbV && avds.length
        ? 'Friday picks one of these when it works out how to start an Android project.'
        : 'Only needed to check Android apps. Install Android Studio and create a device in its Device Manager.',
  });

  // The MCP servers the machine's Claude setup names, and whether each is
  // signed in. Read from the last health check (refreshed by the settings
  // page) so the doctor never waits on a server itself.
  const servers = mcp.machineServers();
  const h = mcp.healthNow();
  const connected = servers.filter(s => h.get(s.name) === 'connected').map(s => s.name);
  const needAuth = servers.filter(s => h.get(s.name) === 'needs_auth').map(s => s.name);
  checks.push({
    id: 'mcp',
    label: 'Tools agents can use',
    group: 'tools',
    required: false,
    ok: servers.length === 0 || connected.length > 0,
    detail: !servers.length
      ? 'None connected'
      : [
          connected.length ? `Connected: ${connected.join(', ')}` : '',
          needAuth.length ? `Need sign-in: ${needAuth.join(', ')}` : '',
          !h.size ? 'Not checked yet' : '',
        ]
          .filter(Boolean)
          .join('; '),
    hint: !servers.length
      ? 'Optional. Tools like Linear or GitHub can be connected for agents to use; a project turns them on under Project settings, Connected tools.'
      : 'A project chooses which of these its agents may use under Project settings, Connected tools.',
  });
  void mcp.health().catch(() => {});

  return { ok: checks.filter(c => c.required).every(c => c.ok), checks };
}

// ---------- caching ----------
//
// Every check above shells out to a CLI or reads MCP config, so running it on
// every Settings visit (or every dashboard poll) is slow and pointless: this
// machine's toolchain does not change from one page load to the next. The
// cache is warmed once at boot, refreshed on a timer, and recomputed on
// demand when a person presses Re-check - a page visit itself never shells
// out.

let cachedReport: DoctorReport | null = null;
let doctorTimer: ReturnType<typeof setInterval> | null = null;
const DOCTOR_REFRESH_MS = 10 * 60 * 1000;

// The MCP row of the first report after boot says "not checked yet": runDoctor
// only kicks the probe off. That first report is recomputed once when the probe
// lands, so the cache does not carry the placeholder until the next timer tick.
// Once per process: if the probe finds no servers at all, the row is right as
// it is and there is nothing to wait for again.
let mcpFollowUp = false;

function computeReport(): DoctorReport {
  const { ok, checks } = runDoctor();
  const report: DoctorReport = { ok, checks, checked_at: nowIso() };
  if (!mcpFollowUp && !mcp.healthNow().size) {
    mcpFollowUp = true;
    void mcp
      .health()
      .then(() => {
        if (cachedReport === report) refreshDoctor();
      })
      .catch(() => {});
  }
  return report;
}

/** The last computed report, computing it once synchronously if nothing has run yet. */
export function getCachedDoctor(): DoctorReport {
  if (!cachedReport) cachedReport = computeReport();
  return cachedReport;
}

/** Recomputes every check now and replaces the cache. */
export function refreshDoctor(): DoctorReport {
  cachedReport = computeReport();
  return cachedReport;
}

/** Keeps the cache warm without anyone visiting the page. Unref'd: never keeps the process alive on its own. */
export function startDoctorTimer(): void {
  if (doctorTimer) return;
  doctorTimer = setInterval(() => refreshDoctor(), DOCTOR_REFRESH_MS);
  doctorTimer.unref();
}

export function stopDoctorTimer(): void {
  if (doctorTimer) clearInterval(doctorTimer);
  doctorTimer = null;
}

function tryAll(cmd: string, args: string[]): string[] | null {
  try {
    const res = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    return res.status === 0
      ? (res.stdout || '')
          .trim()
          .split(/\r?\n/)
          .map(l => l.trim())
      : null;
  } catch {
    return null;
  }
}

const E2E_BIN = fileURLToPath(new URL('../../../e2e/bin/run.mjs', import.meta.url));
