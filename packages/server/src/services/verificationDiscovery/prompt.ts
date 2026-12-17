import { CDP_PORT_TOKEN } from '../verification.js';

// What the discovery agent is asked, and what it is told when its answer did
// not work (docs/verification-discovery-plan.md, Discovery). The agent only
// reads: Friday validates the answer, test-starts it, and saves it.

export const ANSWER_MARKER = 'FRIDAY_VERIFICATION';

export interface DiscoveryPromptInput {
  // Emulators installed on this machine; an Android recipe must name one.
  avds: string[];
  // A person's hint, from "Tell Friday what changed".
  hint?: string;
  // What the last recipe printed when it failed to start, on a rediscovery.
  failure?: string;
}

const ANSWER_SHAPE = [
  `End your reply with one line: ${ANSWER_MARKER} followed by a single JSON object. Nothing after it. Its shape:`,
  '{"kind":"web"|"android"|"desktop"|"other","build":"command or null","start":"command","ready":"/path that answers once it is up","env":{"NAME":"value"},"login":{"user":"...","password":"..."} or null,"avd":"...","apk":"path or null","appId":"com.example.app","why":"one short sentence on how you decided"}',
  'Leave out the fields that do not apply to the kind: web needs start (and usually ready and env); desktop needs start; android needs avd and appId (and usually build and apk); other needs nothing.',
].join('\n');

export function discoveryPrompt(input: DiscoveryPromptInput): string {
  const avds = input.avds.length
    ? `The Android emulators (AVDs) installed on this machine are: ${input.avds.join(', ')}. For an Android app, avd must be one of these exactly.`
    : 'No Android emulators are installed on this machine, so an Android app cannot be started here; answer other for one.';
  return [
    "You are working out how Friday can start this repository's product so a verification stage can drive it. Friday will start it from this worktree on a port of its own with data of its own, so what it drives is this branch and nothing it does touches real data. You only read: use Read, Glob and Grep, never change anything.",
    [
      '## What to read',
      '- package manifests and their scripts (package.json, pyproject.toml, Cargo.toml, go.mod, pom.xml, Gemfile, composer.json, Makefile), README and docs',
      '- `.env.example` and other env samples, docker-compose files',
      '- seed, fixture and migration files, existing e2e or Playwright tests and their config',
      '- Android and Electron markers: `AndroidManifest.xml`, `build.gradle`, `pubspec.yaml`, `electron` in the dependencies',
      '- the code map under `docs/map/` when it exists',
    ].join('\n'),
    [
      '## Keep it off real data',
      'Find how the product is pointed at a data directory, database file or database URL, and how it picks its port. Express that in `env`, using `{port}` for the port Friday picked and `{scratch}` for an empty scratch directory Friday made for this run (for example `MY_APP_PORT={port}`, `DATABASE_URL=sqlite:{scratch}/app.db`). A start command may use both placeholders too. Never point the product at a real database, a shared service, or a path outside `{scratch}`.',
    ].join('\n'),
    [
      '## How to answer by kind',
      '- A web app or a server with a web page or HTTP API: kind web, with the start command, a `ready` path that answers once it is up (a health route, or `/`), and the `env` above.',
      `- A desktop app on Chromium (Electron and the like): kind desktop. The start command must hand the app its debugging port as ${CDP_PORT_TOKEN}, for example \`npm run desktop -- --remote-debugging-port=${CDP_PORT_TOKEN}\`.`,
      `- A mobile app on Android: kind android. ${avds}`,
      '- A command line tool, a library, or a service somebody else hosts: answer exactly `{"kind":"other"}`. Do not invent a way to start it.',
    ].join('\n'),
    [
      '## Credentials',
      'Look for a login the product accepts in a fresh scratch instance: seed scripts, fixtures, env samples, a README "default login" section, test helpers. Also check whether sign-up works in a scratch instance, so an agent could make its own account. Put a login you found in `login`. When there is none, leave `login` out; many products have no sign-in at all.',
    ].join('\n'),
    input.hint ? `## A person told Friday\n${input.hint}` : '',
    input.failure
      ? `## The last recipe did not start\nIt printed:\n\`\`\`\n${input.failure}\n\`\`\`\nWork out what changed and answer with a recipe that starts.`
      : '',
    ANSWER_SHAPE,
    'Be brief in your reasoning and spend the turns on reading the code.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

// Sent to the same session when the answer was refused or did not start.
export function retryPrompt(problem: string, output: string): string {
  return [
    `That did not work: ${problem}`,
    output.trim() ? `The product printed:\n\`\`\`\n${output.trim()}\n\`\`\`` : '',
    `Read what you need to fix it, then answer again the same way: one ${ANSWER_MARKER} line with a single JSON object.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}
