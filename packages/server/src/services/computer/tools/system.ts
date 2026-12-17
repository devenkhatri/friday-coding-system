import { spawn } from 'node:child_process';
import os from 'node:os';
import { nonEmptyString, z } from '../../../validate.js';
import { killTree } from '../../claude.js';
import { register, type ToolResult } from '../registry.js';
import { allowedPath } from './fs.js';

const KEEP = 4000;
const WINDOWS = process.platform === 'win32';

function killAll(pid: number | undefined): void {
  if (!pid) return;
  killTree(pid);
  if (!WINDOWS) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // the group is already gone
    }
  }
}

export function registerSystemTools(): void {
  register({
    name: 'system.exec',
    description: 'Run a shell command and return its exit code and the end of its output.',
    risk: 'high',
    input: z.object({
      command: nonEmptyString(2000),
      cwd: z.string().optional(),
      timeout_ms: z.number().int().min(100).max(60000).default(60000),
    }),
    run: async ({ command, cwd, timeout_ms }, job) => {
      const dir = allowedPath(cwd || os.homedir(), job.userId);
      return new Promise<ToolResult>(resolve => {
        const child = spawn(command, {
          shell: true,
          windowsHide: true,
          cwd: dir,
          detached: !WINDOWS,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const chunks: Buffer[] = [];
        let size = 0;
        const add = (b: Buffer) => {
          chunks.push(b);
          size += b.length;
          // Keep memory bounded; only the tail is ever reported.
          while (size - chunks[0].length > KEEP * 8) size -= chunks.shift()?.length ?? 0;
        };
        child.stdout.on('data', add);
        child.stderr.on('data', add);
        let done = false;
        const finish = (code: number | null, extra = '', killed = false) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          const out = Buffer.concat(chunks).toString('utf8').slice(-KEEP);
          const note = killed ? ` (killed after ${timeout_ms} ms)` : '';
          resolve({ text: `exit ${code}\n${out}${extra}${note}` });
        };
        // Resolve right after the kill: a surviving grandchild can hold the pipes open.
        const timer = setTimeout(() => {
          killAll(child.pid);
          finish(null, '', true);
        }, timeout_ms);
        child.on('error', err => finish(null, err.message));
        child.on('close', code => finish(code));
      });
    },
  });
}
