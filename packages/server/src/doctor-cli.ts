import { runDoctor } from './services/doctor.js';

// "npm run doctor": the environment checks, printed and exited on. Kept out of
// doctor.ts so bundling the server into one file cannot mistake the server for
// the CLI and exit it.
const { ok, checks } = runDoctor();
for (const c of checks) {
  console.log(
    `${c.ok ? 'OK  ' : c.required ? 'FAIL' : 'WARN'}  ${c.label.padEnd(18)} ${c.detail}${c.hint && !c.ok ? `\n      -> ${c.hint}` : ''}`,
  );
}
console.log(ok ? '\nFriday is ready.' : '\nFix the FAIL items above, then try again.');
process.exit(ok ? 0 : 1);
