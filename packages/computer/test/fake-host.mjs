// A host that speaks the protocol from src/protocol.ts, for host.test.ts.
import readline from 'node:readline';

const write = obj => process.stdout.write(JSON.stringify(obj) + '\n');

write({
  event: 'ready',
  platform: 'fake',
  displays: [{ id: 'FAKE1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, primary: true }],
});

readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, op, args } = JSON.parse(line);
  switch (op) {
    case 'echo':
      write({ id, ok: true, result: args });
      break;
    case 'sleep':
      setTimeout(() => write({ id, ok: true, result: { slept: args.ms } }), args.ms);
      break;
    case 'hang':
      break; // never replies
    case 'pid':
      write({ id, ok: true, result: process.pid });
      break;
    case 'crash':
      process.exit(3);
      break;
    case 'bad':
      process.stdout.write('this is not json\n');
      write({ id, ok: true, result: { after: 'bad' } });
      break;
    default:
      write({ id, ok: false, error: 'unknown op' });
  }
});
