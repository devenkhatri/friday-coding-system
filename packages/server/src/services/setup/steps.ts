import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveClaudeBin, claudeVersion } from '../claude.js';
import { nodeMeetsVideoEngine, workspacesNeedingSetup } from '../videoRepo.js';
import type { SetupStepId, SetupStepInfo, SetupOverview } from '@friday/shared';

// The catalogue of things the Health page (and first-run setup) can do on this
// machine: for each SetupStepId, either a command jobs.ts can spawn, or the
// reason it cannot run here plus the command to hand the person so they can run
// it themselves. See docs/health-setup-plan.md, "The setup service".

export const ALL_STEPS: SetupStepId[] = [
  'install-git',
  'install-claude',
  'install-gh',
  'install-browser',
  'video_render',
  'sign-in-claude',
  'sign-in-github',
  'update-claude',
];

// The platform this process actually runs on, narrowed to the three shapes the
// wire type carries; anything else (a BSD, say) is treated as linux, since the
// linux branch below is already the most conservative one (no silent installs).
export function currentPlatform(): SetupOverview['platform'] {
  if (process.platform === 'darwin' || process.platform === 'win32') return process.platform;
  return 'linux';
}

export interface StepCommand {
  cmd: string;
  args: string[];
  cwd?: string;
  shell?: boolean;
}

interface StepResolution {
  available: boolean;
  reason: string;
  terminal: string;
  command: StepCommand | null;
}

// A path resolved to a .cmd/.bat shim (common for npm-installed CLIs on
// Windows) cannot be launched directly by CreateProcess; an .exe, or a bare
// name that resolves to one, can.
function needsShell(binPath: string): boolean {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath);
}

function quoteArg(a: string): string {
  return /\s/.test(a) ? `"${a}"` : a;
}

function formatCommand(cmd: string, args: string[]): string {
  return [cmd, ...args].map(quoteArg).join(' ');
}

function tryRun(cmd: string, args: string[]): boolean {
  try {
    const res = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    return res.status === 0 && !res.error;
  } catch {
    return false;
  }
}

// ---------- tool detection ----------

function resolveWinget(): string | null {
  const res = spawnSync('where.exe', ['winget'], { encoding: 'utf8', windowsHide: true });
  if (res.status === 0) {
    const line = res.stdout
      .split(/\r?\n/)
      .map(l => l.trim())
      .find(Boolean);
    if (line) return line;
  }
  // WindowsApps is not on a service's PATH, and its winget.exe is an app
  // execution alias that fails an existence check while running fine by full
  // path (verified 2026-09-06), so the fallback is tried by running it.
  const fallback = path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps', 'winget.exe');
  return tryRun(fallback, ['--version']) ? fallback : null;
}

function hasBrew(): boolean {
  return tryRun('brew', ['--version']);
}

function hasGh(): boolean {
  return tryRun('gh', ['--version']);
}

// playwright does not export `./cli.js` from its package.json, so a direct
// `require.resolve('playwright/cli.js')` fails; falling back to the resolved
// `playwright/package.json` and joining `cli.js` finds the same file every
// playwright release has shipped at that path. Resolved relative to the e2e
// package's own entry point (the same file doctor.ts's E2E_BIN points at, one
// directory closer since this module lives under services/setup/), so this
// finds the copy of playwright the e2e package actually depends on.
function resolvePlaywrightCli(): string | null {
  try {
    const e2eBin = fileURLToPath(new URL('../../../../e2e/bin/run.mjs', import.meta.url));
    const req = createRequire(e2eBin);
    try {
      return req.resolve('playwright/cli.js');
    } catch {
      const pkgJson = req.resolve('playwright/package.json');
      return path.join(path.dirname(pkgJson), 'cli.js');
    }
  } catch {
    return null;
  }
}

// Resolved once per process: the installer ships with Friday, so its presence
// does not change between two overview fetches, and proving it runs costs a
// Node start each time.
let playwrightCli: string | null | undefined;

function verifiedPlaywrightCli(): string | null {
  if (playwrightCli !== undefined) return playwrightCli;
  const cliPath = resolvePlaywrightCli();
  if (!cliPath) return (playwrightCli = null);
  const res = spawnSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8', windowsHide: true });
  return (playwrightCli = res.status === 0 && res.stdout.trim() ? cliPath : null);
}

// ---------- per-step resolution ----------

const WINGET_GIT_ARGS = [
  'install',
  '--id',
  'Git.Git',
  '-e',
  '--accept-source-agreements',
  '--accept-package-agreements',
];
const WINGET_GH_ARGS = [
  'install',
  '--id',
  'GitHub.cli',
  '-e',
  '--accept-source-agreements',
  '--accept-package-agreements',
];
const NO_WINGET_REASON = 'This Windows does not have the App Installer, so Friday cannot install programs for you.';
const NO_BREW_REASON = 'Friday cannot install this without Homebrew.';
const NO_SUDO_REASON = 'Friday cannot run your package manager as an administrator.';

function wingetInstallStep(wingetArgs: string[], brewFormula: string, aptPackage: string): StepResolution {
  const platform = currentPlatform();
  if (platform === 'win32') {
    const winget = resolveWinget();
    if (!winget) return { available: false, reason: NO_WINGET_REASON, terminal: '', command: null };
    return {
      available: true,
      reason: '',
      terminal: formatCommand('winget', wingetArgs),
      command: { cmd: winget, args: wingetArgs, shell: needsShell(winget) },
    };
  }
  if (platform === 'darwin') {
    if (!hasBrew()) {
      const xcodeFallback = brewFormula === 'git' ? 'xcode-select --install' : `brew install ${brewFormula}`;
      return { available: false, reason: NO_BREW_REASON, terminal: xcodeFallback, command: null };
    }
    return {
      available: true,
      reason: '',
      terminal: formatCommand('brew', ['install', brewFormula]),
      command: { cmd: 'brew', args: ['install', brewFormula] },
    };
  }
  // linux
  return {
    available: false,
    reason: NO_SUDO_REASON,
    terminal: `sudo apt-get install -y ${aptPackage}`,
    command: null,
  };
}

function claudeInstallStep(): StepResolution {
  if (currentPlatform() === 'win32') {
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://claude.ai/install.ps1 | iex'];
    return {
      available: true,
      reason: '',
      terminal: formatCommand('powershell', args),
      command: { cmd: 'powershell', args },
    };
  }
  const args = ['-lc', 'curl -fsSL https://claude.ai/install.sh | bash'];
  return { available: true, reason: '', terminal: formatCommand('bash', args), command: { cmd: 'bash', args } };
}

function browserInstallStep(): StepResolution {
  const cliPath = verifiedPlaywrightCli();
  if (!cliPath) {
    return {
      available: false,
      reason: 'Friday could not find the browser installer on this machine.',
      terminal: '',
      command: null,
    };
  }
  const args = [cliPath, 'install', 'chromium'];
  return {
    available: true,
    reason: '',
    terminal: formatCommand(process.execPath, args),
    command: { cmd: process.execPath, args },
  };
}

// Runs in every video workspace that is not ready: install the template's
// dependencies, then download the Remotion browser. One child process, streamed
// into the row's panel like any other step; the workspaces are named as arguments.
const VIDEO_RENDER_SCRIPT = [
  "const { spawnSync } = require('node:child_process');",
  "const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';",
  'let failed = 0;',
  'for (const dir of process.argv.slice(1)) {',
  '  console.log("Preparing " + dir);',
  '  for (const args of [["install", "--no-audit", "--no-fund"], ["exec", "--", "remotion", "browser", "ensure"]]) {',
  "    const r = spawnSync(npm, args, { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' });",
  '    if (r.status !== 0) { failed++; break; }',
  '  }',
  '}',
  'process.exit(failed ? 1 : 0);',
].join('\n');

function videoRenderStep(): StepResolution {
  const dirs = workspacesNeedingSetup().map(r => r.path);
  if (!dirs.length) {
    return {
      available: false,
      reason: 'No project has a video workspace that needs setting up.',
      terminal: '',
      command: null,
    };
  }
  if (!nodeMeetsVideoEngine()) {
    return {
      available: false,
      reason: `Rendering a video needs Node 22.18 or newer; this Friday runs Node ${process.versions.node}.`,
      terminal: '',
      command: null,
    };
  }
  const args = ['-e', VIDEO_RENDER_SCRIPT, ...dirs];
  return {
    available: true,
    reason: '',
    terminal: dirs.map(d => `cd ${quoteArg(d)} && npm install && npm exec -- remotion browser ensure`).join('\n'),
    command: { cmd: process.execPath, args },
  };
}

function githubSignInStep(): StepResolution {
  const args = ['auth', 'login', '--web', '--hostname', 'github.com', '--git-protocol', 'https', '--skip-ssh-key'];
  const available = hasGh();
  return {
    available,
    reason: available ? '' : 'Install the GitHub CLI first.',
    terminal: formatCommand('gh', args),
    command: available ? { cmd: 'gh', args } : null,
  };
}

function claudeSignInStep(): StepResolution {
  const bin = resolveClaudeBin();
  const available = claudeVersion() !== null;
  const args = ['auth', 'login'];
  return {
    available,
    reason: available ? '' : 'Install Claude Code first.',
    terminal: formatCommand(bin, args),
    command: available ? { cmd: bin, args, shell: needsShell(bin) } : null,
  };
}

// The CLI's own self-update, the exact command the "does not support this
// model" error names. Runs the same way a sign-in does: one child process,
// streamed into the row's panel.
function claudeUpdateStep(): StepResolution {
  const bin = resolveClaudeBin();
  const available = claudeVersion() !== null;
  const args = ['update'];
  return {
    available,
    reason: available ? '' : 'Install Claude Code first.',
    terminal: formatCommand(bin, args),
    command: available ? { cmd: bin, args, shell: needsShell(bin) } : null,
  };
}

function resolveStep(step: SetupStepId): StepResolution {
  switch (step) {
    case 'install-git':
      return wingetInstallStep(WINGET_GIT_ARGS, 'git', 'git');
    case 'install-gh':
      return wingetInstallStep(WINGET_GH_ARGS, 'gh', 'gh');
    case 'install-claude':
      return claudeInstallStep();
    case 'install-browser':
      return browserInstallStep();
    case 'video_render':
      return videoRenderStep();
    case 'sign-in-github':
      return githubSignInStep();
    case 'sign-in-claude':
      return claudeSignInStep();
    case 'update-claude':
      return claudeUpdateStep();
  }
}

export function stepInfo(step: SetupStepId): SetupStepInfo {
  const r = resolveStep(step);
  return { id: step, available: r.available, reason: r.reason, terminal: r.terminal };
}

export function stepInfos(): SetupStepInfo[] {
  return ALL_STEPS.map(stepInfo);
}

/** The command to spawn for a step, or null when it cannot run silently here. */
export function commandFor(step: SetupStepId): StepCommand | null {
  return resolveStep(step).command;
}
