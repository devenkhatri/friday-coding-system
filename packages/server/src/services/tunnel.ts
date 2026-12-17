import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { getSetting, setSetting, many } from '../db.js';
import type { UserRow } from '../db/rows.js';
import * as push from './push.js';
import { PORT } from '../env.js';
import { log } from '../log.js';

// Remote access via a Cloudflare quick tunnel: a managed `cloudflared` child
// that exposes this Friday at a random https://*.trycloudflare.com URL. No
// account, no config; the URL changes on every start. Friday's own login is
// the door lock. The tunnel restarts with the server when enabled.

interface TunnelState {
  status: 'stopped' | 'starting' | 'running' | 'error' | 'not-installed';
  url: string | null;
  error: string | null;
  installed: boolean;
}

let child: ChildProcess | null = null;
let state: TunnelState = { status: 'stopped', url: null, error: null, installed: false };
let stopping = false;

export function cloudflaredInstalled(): boolean {
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  return spawnSync(cmd, ['cloudflared'], { windowsHide: true }).status === 0;
}

export function getStatus(): TunnelState {
  return { ...state, installed: cloudflaredInstalled() };
}

export function start(): TunnelState {
  if (!cloudflaredInstalled()) {
    state = { status: 'not-installed', url: null, error: 'cloudflared is not installed', installed: false };
    return state;
  }
  if (child && state.status !== 'error') return getStatus();

  stopping = false;
  state = { status: 'starting', url: null, error: null, installed: true };
  child = spawn('cloudflared', ['tunnel', '--url', `http://127.0.0.1:${PORT}`, '--no-autoupdate'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const onData = (d: Buffer) => {
    const text = d.toString();
    const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && state.status !== 'running') {
      state = { status: 'running', url: m[0], error: null, installed: true };
      log.info(`Tunnel up: ${m[0]}`);
      // A quick tunnel gets a new address on every start. Push it to every
      // admin's phone so the link is in their pocket without looking it up.
      if (getSetting('tunnel_last_url') !== m[0]) {
        setSetting('tunnel_last_url', m[0]);
        const admins = many<Pick<UserRow, 'id'>>("SELECT id FROM users WHERE role IN ('owner','admin')").map(u => u.id);
        push
          .notifyUsers(admins, { title: 'Friday has a new remote address', body: m[0], url: m[0], tag: 'tunnel' })
          .catch(() => {});
      }
    }
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData); // cloudflared logs the URL on stderr

  child.on('exit', code => {
    child = null;
    if (stopping) {
      state = { status: 'stopped', url: null, error: null, installed: true };
    } else {
      state = { status: 'error', url: null, error: `tunnel exited with code ${code}`, installed: true };
      // If remote access is meant to be on, try to bring it back.
      if (getSetting('remote_tunnel') === '1')
        setTimeout(() => {
          if (!child) start();
        }, 15_000).unref();
    }
  });

  child.on('error', err => {
    child = null;
    state = { status: 'error', url: null, error: err.message, installed: true };
  });

  setSetting('remote_tunnel', '1');
  return getStatus();
}

export function stop(): TunnelState {
  setSetting('remote_tunnel', '0');
  stopping = true;
  if (child) {
    if (process.platform === 'win32')
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else child.kill('SIGTERM');
    child = null;
  }
  state = { status: 'stopped', url: null, error: null, installed: cloudflaredInstalled() };
  return getStatus();
}

export function bootAutostart(): void {
  if (getSetting('remote_tunnel') === '1') {
    const s = start();
    if (s.status === 'not-installed') log.info('Remote tunnel enabled but cloudflared is not installed.');
  }
}
