// A stand-in for adb, for the emulator service's tests: logs every call to
// FAKE_ADB_LOG, reports the device booted from the FAKE_BOOT_AFTER-th boot
// poll on, and answers install and kill the way adb does.
import fs from 'node:fs';

const args = process.argv.slice(2);
const log = process.env.FAKE_ADB_LOG;
if (log) fs.appendFileSync(log, JSON.stringify(args) + '\n');
const rest = args[0] === '-s' ? args.slice(2) : args;

if (rest[0] === 'shell' && rest[1] === 'getprop') {
  const polls = log
    ? fs
        .readFileSync(log, 'utf8')
        .split('\n')
        .filter(l => l.includes('getprop')).length
    : 1;
  process.stdout.write(polls >= Number(process.env.FAKE_BOOT_AFTER ?? 1) ? '1\n' : '\n');
  process.exit(0);
}
if (rest[0] === 'install') {
  process.stdout.write(process.env.FAKE_INSTALL_FAILS ? 'Failure [INSTALL_FAILED_TEST_ONLY]\n' : 'Success\n');
  process.exit(0);
}
if (rest[0] === 'emu' && rest[1] === 'kill') {
  // Reaches the fake emulator through its pid file, the way the real adb
  // reaches the emulator's console.
  const pidFile = process.env.FAKE_EMULATOR_PID;
  if (pidFile && fs.existsSync(pidFile)) {
    try {
      process.kill(Number(fs.readFileSync(pidFile, 'utf8')));
    } catch {
      /* already gone */
    }
  }
  process.stdout.write('OK: killing emulator\n');
  process.exit(0);
}
process.exit(0);
