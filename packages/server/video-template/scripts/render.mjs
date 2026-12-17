// Renders the cut.
//
//   npm run render            out/video.mp4, one still per scene (out/scene-NN.png),
//                             and out/manifest.json in the evidence recorder's shape
//   npm run smoke             twelve frames at quarter scale into out/smoke/, no stills
//                             and no manifest; a quick proof that every scene draws
//
// Flags: --format 16:9|9:16|1:1 overrides the cut's format; --cut <file> renders
// another cut file instead of src/cut.json.
//
// The cut is validated and timed by src/storyboard.ts itself, imported here
// through Node's built-in TypeScript type stripping (Node 22.18 or later), so
// the composition and this script can never disagree about the contract.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle } from '@remotion/bundler';
import { ensureBrowser, openBrowser, renderMedia, renderStill, selectComposition } from '@remotion/renderer';
import { audioFingerprint } from '../src/audio.ts';
import { DEFAULT_FPS, FORMATS, parseCut, sceneFrames } from '../src/storyboard.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'out');
const publicDir = path.join(root, 'public');
const SMOKE_FRAMES = 12;

function parseArgs(argv) {
  const args = { smoke: false, format: undefined, cut: path.join(root, 'src', 'cut.json') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--smoke') args.smoke = true;
    else if (a === '--format') args.format = argv[++i];
    else if (a === '--cut') args.cut = path.resolve(argv[++i]);
    else throw new Error(`Unknown argument ${a}`);
  }
  return args;
}

// Every file the cut names must exist under public/ before anything renders,
// so a missing asset is one clear message rather than a failed frame.
function missingAssets(cut) {
  const named = [];
  for (const s of cut.scenes) {
    if (s.file) named.push([`scene ${s.id} file`, s.file]);
    if (s.voice) named.push([`scene ${s.id} voice`, s.voice]);
  }
  if (cut.music?.file) named.push(['music', cut.music.file]);
  return named
    .filter(([, rel]) => !fs.existsSync(path.join(publicDir, rel)))
    .map(([what, rel]) => `${what}: public/${rel}`);
}

function timeline(cut) {
  const fps = cut.fps ?? DEFAULT_FPS;
  let start = 0;
  return cut.scenes.map((scene, i) => {
    const frames = sceneFrames(scene, fps);
    const entry = { scene, index: i, start, frames };
    start += frames;
    return entry;
  });
}

const pad = n => String(n).padStart(2, '0');
const stillName = entry =>
  `scene-${/^\d+$/.test(entry.scene.id) ? pad(Number(entry.scene.id)) : pad(entry.index + 1)}.png`;
// The still is taken halfway through the scene, once its entrance has settled;
// the manifest's `at` is still the scene's start second, where a player seeks.
const stillFrame = entry => entry.start + Math.floor(entry.frames / 2);

// Each scene's still frame first, so every scene draws at least once, then
// frames spread evenly over the cut until there are twelve.
function smokeFrames(entries, total) {
  const want = Math.min(SMOKE_FRAMES, total);
  const picked = new Set(entries.slice(0, want).map(stillFrame));
  for (let slots = want - picked.size; picked.size < want; slots++) {
    for (let k = 0; k < slots && picked.size < want; k++) {
      picked.add(Math.min(total - 1, Math.floor(((k + 0.5) * total) / slots)));
    }
  }
  return [...picked].sort((x, y) => x - y);
}

function clearOutputs(dir, match) {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) if (match(f)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
}

// Logs every tenth of the way; `p` runs from 0 to `scale`.
function progress(label, scale = 1) {
  let last = -1;
  return p => {
    const step = Math.floor((p / scale) * 10);
    if (step > last) {
      last = step;
      console.log(`${label} ${step * 10}%`);
    }
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.format !== undefined && !FORMATS.includes(args.format)) {
    throw new Error(`--format is one of ${FORMATS.join(', ')}`);
  }
  const parsed = parseCut(JSON.parse(fs.readFileSync(args.cut, 'utf8')));
  const cut = { ...parsed, format: args.format ?? parsed.format };
  const missing = missingAssets(cut);
  if (missing.length) throw new Error(`The cut names files that are not in public/:\n  ${missing.join('\n  ')}`);

  const startedAt = new Date();
  await ensureBrowser();
  const serveUrl = await bundle({
    entryPoint: path.join(root, 'src', 'index.ts'),
    rootDir: root,
    publicDir,
    onProgress: progress('bundle', 100),
  });
  const inputProps = { cut, format: cut.format };
  const browser = await openBrowser('chrome');
  try {
    const composition = await selectComposition({ serveUrl, id: 'Main', inputProps, puppeteerInstance: browser });
    const entries = timeline(cut);
    const common = { composition, serveUrl, inputProps, puppeteerInstance: browser, logLevel: 'warn' };

    if (args.smoke) {
      const dir = path.join(outDir, 'smoke');
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      const frames = smokeFrames(entries, composition.durationInFrames);
      for (const frame of frames) {
        await renderStill({
          ...common,
          frame,
          scale: 0.25,
          imageFormat: 'jpeg',
          output: path.join(dir, `frame-${String(frame).padStart(5, '0')}.jpeg`),
        });
      }
      console.log(
        `Smoke passed: ${frames.length} frames of ${composition.durationInFrames} at quarter scale in out/smoke/.`,
      );
      return;
    }

    fs.mkdirSync(outDir, { recursive: true });
    const renderProgress = progress('render');
    clearOutputs(outDir, f => /^scene-.*\.png$/.test(f) || f === 'video.mp4' || f === 'manifest.json');
    await renderMedia({
      ...common,
      codec: 'h264',
      outputLocation: path.join(outDir, 'video.mp4'),
      onProgress: ({ progress: p }) => renderProgress(p),
    });
    const fingerprint = audioFingerprint(
      cut,
      entries.map(e => ({ scene: e.scene, start: e.start, frames: e.frames })),
      composition.fps,
      rel =>
        createHash('sha256')
          .update(fs.readFileSync(path.join(publicDir, rel)))
          .digest('hex'),
    );
    const steps = [];
    for (const entry of entries) {
      const screenshot = stillName(entry);
      await renderStill({
        ...common,
        frame: stillFrame(entry),
        imageFormat: 'png',
        output: path.join(outDir, screenshot),
      });
      steps.push({
        name: `${entry.scene.id} ${entry.scene.title}`,
        screenshot,
        at: Math.round((entry.start / composition.fps) * 100) / 100,
        status: 'passed',
        audio_hash: fingerprint.scenes[entry.scene.id],
      });
    }
    const seconds = Math.round((composition.durationInFrames / composition.fps) * 10) / 10;
    const manifest = {
      flow: cut.title,
      video: 'video.mp4',
      status: 'passed',
      summary: `${steps.length} scene${steps.length === 1 ? '' : 's'}, ${seconds} s at ${composition.width}x${composition.height}.`,
      started_at: startedAt.toISOString(),
      finished_at: new Date().toISOString(),
      audio_hash: fingerprint.track,
      steps,
    };
    fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    console.log(`Rendered out/video.mp4, ${steps.length} stills and out/manifest.json (${manifest.summary})`);
  } finally {
    await browser.close({ silent: true });
  }
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
