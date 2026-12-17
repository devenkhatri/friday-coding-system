// Bundles the compiled server (packages/server/dist) into one file the desktop
// app can ship as a resource: no node_modules to package, no tsx at runtime.
// Everything that is not a Node builtin is inlined.
import { build } from 'esbuild';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const entry = path.join(root, 'packages/server/dist/index.js');
if (!fs.existsSync(entry)) {
  console.error('packages/server/dist/index.js is missing: run "npm run build:server" first');
  process.exit(1);
}
const outDir = path.join(here, '..', 'server');
fs.mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [entry],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: path.join(outDir, 'server.mjs'),
  // esbuild's ESM output needs a require shim for the CommonJS packages it inlines.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: 'info',
});

// Seed workflows are read relative to the server file at runtime.
const seedsSrc = path.join(root, 'packages/server/seed-workflows');
const seedsDst = path.join(outDir, '..', 'seed-workflows');
fs.rmSync(seedsDst, { recursive: true, force: true });
fs.cpSync(seedsSrc, seedsDst, { recursive: true });
// The video template is read relative to the server file too (env.ts resolves
// '../video-template'), so it sits beside seed-workflows. Dependencies, renders
// and git metadata are never shipped; the workspace installs its own.
const templateSrc = path.join(root, 'packages/server/video-template');
const templateDst = path.join(outDir, '..', 'video-template');
fs.rmSync(templateDst, { recursive: true, force: true });
fs.cpSync(templateSrc, templateDst, {
  recursive: true,
  filter: src => !['node_modules', 'out', '.git'].includes(path.basename(src)),
});
// The MCP shim is dependency-free and rides along in the bundle so the operator's
// Claude Code process can spawn the computer-control MCP bridge and post tool calls back to the server.
const shimSrc = path.join(root, 'packages/server/bin/friday-computer-mcp.mjs');
const shimDst = path.join(outDir, 'friday-computer-mcp.mjs');
fs.copyFileSync(shimSrc, shimDst);
console.log('server bundle ready:', path.relative(root, path.join(outDir, 'server.mjs')));
