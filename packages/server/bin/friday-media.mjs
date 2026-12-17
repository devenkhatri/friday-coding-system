#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

// friday-media: how a video run's stage asks Friday for a generated clip,
// still, voiceover, music bed or sound effect (docs/video-plan.md,
// Sub-project 4). Dependency-free on purpose - it runs in whatever worktree the
// stage is in. It holds no provider key: it sends the request to the Friday
// server with the run's token, and the server picks the provider, checks the
// budget, calls the vendor and writes the file.
//
//   friday-media clip  --prompt <text> --seconds <n> [--aspect 16:9|9:16|1:1] [--resolution 720p|1080p|4k] [--image <path>]
//   friday-media still --prompt <text> [--aspect 16:9|9:16|1:1]
//   friday-media voice (--text <text> | --text-file <path>) [--voice <id>]
//   friday-media music --prompt <text> --seconds <n> [--sfx]
//
// Every command takes --out <path> (required), and optionally --scene <id>,
// --provider <id> (overrides the project's choice) and --model <id>. It blocks
// until the file is written, then prints the result as one line of JSON:
//   {"job_id":1,"file":"...","provider":"fake","model":"fake-still","cost_usd":0,"seconds":null,"cached":false}
// `file` keeps the extension of what was actually made, so it can differ from
// --out. On failure it prints {"error":"...","code":"..."} and exits 1; the
// codes are unauthorized, bad_request, no_provider, over_budget,
// vendor_refused and vendor_timeout.

const USAGE = `usage: friday-media <clip|still|voice|music> --out <path> [options]
  clip   --prompt <text> --seconds <n> [--aspect 16:9|9:16|1:1] [--resolution <r>] [--image <path>]
  still  --prompt <text> [--aspect 16:9|9:16|1:1]
  voice  --text <text> | --text-file <path> [--voice <id>]
  music  --prompt <text> --seconds <n> [--sfx]
  every command: --out <path> [--scene <id>] [--provider <id>] [--model <id>]`;

const KINDS = new Set(['clip', 'still', 'voice', 'music']);
const BOOLEAN_FLAGS = new Set(['sfx']);
const DEADLINE_MS = 20 * 60_000;

class CliError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new CliError('bad_request', `unexpected argument ${arg}\n${USAGE}`);
    const eq = arg.indexOf('=');
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = eq === -1 ? true : arg.slice(eq + 1) !== 'false';
      continue;
    }
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined) throw new CliError('bad_request', `--${name} needs a value`);
    flags[name] = value;
  }
  return flags;
}

function required(flags, name) {
  if (flags[name] === undefined || flags[name] === '') throw new CliError('bad_request', `--${name} is required`);
  return flags[name];
}

function seconds(flags) {
  const n = Number(required(flags, 'seconds'));
  if (!Number.isFinite(n) || n <= 0) throw new CliError('bad_request', '--seconds must be a positive number');
  return n;
}

// The request body for one command; paths are made absolute against the
// directory the stage ran the command in, since the server resolves them
// against the run's worktree and refuses anything outside it.
function body(kind, flags) {
  const common = {
    out: path.resolve(required(flags, 'out')),
    scene: flags.scene ?? null,
    stage_id: process.env.FRIDAY_STAGE_ID || null,
    provider: flags.provider ?? null,
    model: flags.model ?? null,
  };
  switch (kind) {
    case 'clip':
      return {
        ...common,
        prompt: required(flags, 'prompt'),
        seconds: seconds(flags),
        aspect: flags.aspect ?? '16:9',
        resolution: flags.resolution ?? null,
        image: flags.image ? path.resolve(flags.image) : null,
      };
    case 'still':
      return { ...common, prompt: required(flags, 'prompt'), aspect: flags.aspect ?? '16:9' };
    case 'voice': {
      const text = flags['text-file'] ? fs.readFileSync(path.resolve(flags['text-file']), 'utf8') : flags.text;
      if (!text || !text.trim()) throw new CliError('bad_request', '--text or --text-file is required');
      return { ...common, text, voice: flags.voice ?? null };
    }
    case 'music':
      return { ...common, prompt: required(flags, 'prompt'), seconds: seconds(flags), sound_effect: !!flags.sfx };
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function call(url, init) {
  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    throw new CliError('vendor_timeout', `could not reach Friday at ${url}: ${err.cause?.message ?? err.message}`);
  }
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new CliError(
      'bad_request',
      `Friday answered ${res.status} with something that is not JSON: ${text.slice(0, 200)}`,
    );
  }
  if (!res.ok) throw new CliError(json.code ?? 'bad_request', json.error ?? `Friday answered ${res.status}`);
  return { status: res.status, json };
}

async function main(argv) {
  const [kind, ...rest] = argv;
  if (!kind || kind === '--help' || kind === 'help') {
    process.stdout.write(USAGE + '\n');
    return 0;
  }
  if (!KINDS.has(kind)) throw new CliError('bad_request', `unknown command ${kind}\n${USAGE}`);
  const api = process.env.FRIDAY_API_URL;
  const token = process.env.FRIDAY_RUN_TOKEN;
  if (!api || !token) {
    throw new CliError(
      'unauthorized',
      'FRIDAY_API_URL and FRIDAY_RUN_TOKEN are not set; friday-media works only inside a video run’s stage.',
    );
  }
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const base = api.replace(/\/+$/, '');
  const started = Date.now();
  let { status, json } = await call(`${base}/api/media/${kind}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body(kind, parseArgs(rest))),
  });
  // 202: still with the vendor. Ask again; the server holds each ask a while,
  // and a restart in between only costs a retry, since the job resumes itself.
  let misses = 0;
  while (status === 202) {
    if (Date.now() - started > DEADLINE_MS)
      throw new CliError('vendor_timeout', `job ${json.job_id} is still running after 20 minutes`);
    try {
      ({ status, json } = await call(`${base}/api/media/jobs/${json.job_id}`, { headers }));
      misses = 0;
    } catch (err) {
      if (err.code !== 'vendor_timeout' || ++misses > 30) throw err;
      await sleep(5_000);
    }
  }
  if (!json.file || !fs.existsSync(json.file))
    throw new CliError('vendor_refused', `Friday reported ${json.file} but it is not there`);
  process.stdout.write(JSON.stringify(json) + '\n');
  return 0;
}

main(process.argv.slice(2)).then(
  code => {
    process.exitCode = code;
  },
  err => {
    const code = err instanceof CliError ? err.code : 'bad_request';
    process.stdout.write(JSON.stringify({ error: err.message, code }) + '\n');
    process.exitCode = 1;
  },
);
