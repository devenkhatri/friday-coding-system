// A stand-in for the Android emulator binary: lists the AVDs it was told
// about, and otherwise pretends to boot by staying alive until killed.
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '-list-avds') {
  process.stdout.write((process.env.FAKE_AVDS ?? 'Pixel_9_API_34').split(',').join('\n') + '\n');
  process.exit(0);
}
if (process.env.FAKE_EMULATOR_EXIT) {
  process.stderr.write('emulator: ERROR: no such AVD\n');
  process.exit(Number(process.env.FAKE_EMULATOR_EXIT));
}
// Stays alive until adb's 'emu kill' reaches it through the pid file, the way
// the real emulator answers its console.
if (process.env.FAKE_EMULATOR_PID) fs.writeFileSync(process.env.FAKE_EMULATOR_PID, String(process.pid));
setInterval(() => {}, 1000);
