#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { flow, browserInstalled, DEFAULT_OUT_DIR } from '../src/index.mjs';
import { selectSpecs, resolveBaseRef } from '../src/changed.mjs';

// friday-e2e: runs the flows a verification stage wrote, and says where the
// evidence landed in the exact shape the stage result wants.
//
//   friday-e2e run [spec ...]        run the given specs, or every e2e/friday/**/*.spec.{mjs,js}
//   friday-e2e run --changed         run only the specs this branch added or modified,
//                                    relative to FRIDAY_BASE_BRANCH (or origin/main, or main)
//   friday-e2e doctor                is the browser installed?
//
// An explicit spec path always wins over --changed. A spec is a module whose
// default export takes { flow } and runs one or more flows. Exit code 1 when
// any flow failed, 2 when there was nothing to run, so either can be a
// stage's check command.

const SPEC_DIR = path.join('e2e', 'friday');

async function run(args) {
  const { specs, mode } = selectSpecs(args, { cwd: process.cwd(), specDir: SPEC_DIR });
  if (!specs.length) {
    if (mode === 'changed') {
      console.error(
        `no changed flows: --changed found no spec under ${SPEC_DIR}/ added or modified relative to ` +
          `${resolveBaseRef(process.cwd())} (set FRIDAY_BASE_BRANCH to point at a different base, or name a spec file to run it directly).`,
      );
    } else {
      console.error(
        `no flows found: write one under ${SPEC_DIR}/ (for example ${path.join(SPEC_DIR, 'profile-dropdown.spec.mjs')}) or name the spec file.`,
      );
    }
    return 2;
  }
  const outDir = process.env.FRIDAY_EVIDENCE_DIR ?? DEFAULT_OUT_DIR;
  const results = [];
  for (const spec of specs) {
    const mod = await import(pathToFileURL(path.resolve(spec)).href);
    if (typeof mod.default !== 'function') {
      console.error(`${spec}: the default export must be a function taking { flow }`);
      results.push({ spec, flow: path.basename(spec), status: 'error', dir: null });
      continue;
    }
    const runs = [];
    const record = async (name, body, opts) => {
      const r = await flow(name, body, { ...opts, outDir });
      runs.push(r);
      return r;
    };
    try {
      await mod.default({ flow: record });
      if (!runs.length)
        results.push({ spec, flow: path.basename(spec), status: 'error', dir: null, error: 'the spec ran no flow' });
    } catch (err) {
      results.push({ spec, flow: path.basename(spec), status: 'error', dir: null, error: String(err?.message ?? err) });
    }
    for (const r of runs)
      results.push({
        spec,
        flow: r.flow,
        status: r.status,
        dir: path.relative(process.cwd(), r.dir),
        summary: r.summary,
      });
  }

  for (const r of results) {
    const mark = r.status === 'passed' ? 'PASS' : r.status === 'failed' ? 'FAIL' : 'ERROR';
    console.log(
      `${mark}  ${r.flow}${r.dir ? `  ->  ${r.dir}` : ''}${r.summary ? `\n      ${r.summary}` : r.error ? `\n      ${r.error}` : ''}`,
    );
  }
  const items = results
    .filter(r => r.dir)
    .map(r => ({ dir: r.dir.split(path.sep).join('/'), manifest: 'manifest.json' }));
  if (items.length) {
    console.log('');
    console.log('Attach these as evidence on your stage result:');
    console.log(JSON.stringify(items));
  }
  return results.every(r => r.status === 'passed') ? 0 : 1;
}

async function doctor() {
  const b = await browserInstalled();
  if (b.ok) {
    console.log(`ok  chromium at ${b.path}`);
    return 0;
  }
  console.log(
    `missing  chromium is not installed${b.error ? ` (${b.error})` : ''}. Run: npx playwright install chromium`,
  );
  return 1;
}

const [cmd, ...rest] = process.argv.slice(2);
const code =
  cmd === 'run'
    ? await run(rest)
    : cmd === 'doctor'
      ? await doctor()
      : (console.error('usage: friday-e2e run [--changed] [spec ...] | friday-e2e doctor'), 2);
process.exit(code);
