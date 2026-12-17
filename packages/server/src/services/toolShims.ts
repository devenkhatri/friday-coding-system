import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ROOT } from '../env.js';

// The tools Friday hands a stage, as a directory to put on its PATH.
//
// friday-e2e (the flow recorder) and friday-media (a video stage's way to ask
// for a generated clip, still, voice or music - docs/video-plan.md, Sub-project
// 4) live here, and nothing else. Friday's own node_modules/.bin must never be
// on an agent's PATH: it holds tsc, vite and vitest too, and a stage working in
// another repository would pick Friday's copies over that repository's.

const SHIM_DIR = path.join(DATA_DIR, 'bin');

export const TOOLS: Readonly<Record<string, string>> = {
  'friday-e2e': path.join(ROOT, 'packages', 'e2e', 'bin', 'run.mjs'),
  'friday-media': path.join(ROOT, 'packages', 'server', 'bin', 'friday-media.mjs'),
};

function writeIfChanged(file: string, body: string, mode?: number): void {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== body) fs.writeFileSync(file, body, { mode });
}

// Writes the shims when missing or stale, and returns the directory.
export function shimDir(): string {
  fs.mkdirSync(SHIM_DIR, { recursive: true });
  for (const [name, script] of Object.entries(TOOLS)) {
    writeIfChanged(path.join(SHIM_DIR, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    writeIfChanged(path.join(SHIM_DIR, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 0o755);
  }
  return SHIM_DIR;
}

// PATH with the shims in front. Windows keeps its own name for the variable,
// so the caller sets whichever key the process already has.
export function pathWithShims(base: NodeJS.ProcessEnv = process.env): { key: string; value: string } {
  const key = Object.keys(base).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
  return { key, value: [shimDir(), base[key] ?? ''].filter(Boolean).join(path.delimiter) };
}
