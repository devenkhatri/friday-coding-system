import path from 'node:path';
import { SEED_FILE, seedMasterData, writeExport, exportMasterData } from './services/seed.js';

// "npm run seed": apply the master-data file, or write one from what is already
// here. Kept out of seed.ts for the same reason doctor-cli is kept out of
// doctor.ts - bundling the server must not let it mistake the server for the CLI
// and exit it.

const argv = process.argv.slice(2);
const has = (flag: string) => argv.includes(flag);
const valueOf = (flag: string) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};

const file = path.resolve(valueOf('--file') ?? SEED_FILE);

if (has('--help') || has('-h')) {
  console.log(
    [
      'Usage: npm run seed -w @friday/server -- [options]',
      '',
      '  --export           write the current projects, repos, members and labels to the seed file',
      '  --print            print that export to stdout instead of writing it',
      '  --dry-run          report what seeding would create, and change nothing',
      '  --file <path>      use this file instead of the default',
      '',
      `Default file: ${SEED_FILE}`,
      '',
      'Seeding is create-only: a project already in the database is left alone.',
    ].join('\n'),
  );
  process.exit(0);
}

if (has('--print')) {
  process.stdout.write(exportMasterData());
  process.exit(0);
}

if (has('--export')) {
  writeExport(file);
  console.log(`Wrote ${file}`);
  console.log('Keep it somewhere that survives this machine; it is the only copy of the workspace shape.');
  process.exit(0);
}

const report = await seedMasterData(file, { dryRun: has('--dry-run') });
if (!report) {
  console.log(`No seed file at ${file}.`);
  console.log('Write one from the current database with:  npm run seed -w @friday/server -- --export');
  console.log(`Or start from the example at packages/server/seed-data/example.yaml`);
  process.exit(1);
}

const mark: Record<string, string> = { created: '+', present: '=', skipped: '!' };
for (const e of report.entries) {
  console.log(`${mark[e.action]} ${e.kind.padEnd(9)} ${e.name}${e.detail ? `  - ${e.detail}` : ''}`);
}
console.log(
  report.dryRun
    ? `\nDry run: ${report.created} row(s) would be created, ${report.skipped} skipped.`
    : `\n${report.created} row(s) created, ${report.skipped} skipped.`,
);
process.exit(report.skipped ? 1 : 0);
