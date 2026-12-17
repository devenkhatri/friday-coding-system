// The offline speech engine (voice activity detection + Whisper) needs a few
// binary assets served from our own origin: the Silero VAD model, its audio
// worklet, and onnxruntime's wasm. Copied out of node_modules at build time so
// nothing is fetched from a CDN at runtime (the desktop app may be offline).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dest = path.resolve(here, '../public/vad');
fs.mkdirSync(dest, { recursive: true });

// onnxruntime-web hides package.json behind exports, so find both by walking up to a node_modules that has them.
function findDist(pkg) {
  for (const base of [path.resolve(here, '../node_modules'), path.resolve(here, '../../../node_modules')]) {
    const d = path.join(base, pkg, 'dist');
    if (fs.existsSync(d)) return d;
  }
  throw new Error(pkg + ' is not installed');
}
const vadDist = findDist('@ricky0123/vad-web');
const ortDist = findDist('onnxruntime-web');
const files = [
  ...['silero_vad_v5.onnx', 'silero_vad_legacy.onnx', 'vad.worklet.bundle.min.js'].map(f => path.join(vadDist, f)),
  ...fs
    .readdirSync(ortDist)
    .filter(f => /^ort-wasm-simd-threaded(\.jsep)?\.(wasm|mjs)$/.test(f))
    .map(f => path.join(ortDist, f)),
];
for (const f of files) fs.copyFileSync(f, path.join(dest, path.basename(f)));
console.log(`speech assets: ${files.length} files -> public/vad`);
