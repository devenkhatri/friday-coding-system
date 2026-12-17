import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { HostProcess, type HostProcessOptions } from '../src/host.js';

const FAKE_HOST = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-host.mjs');

let hosts: HostProcess[] = [];
let logs: string[] = [];

function fakeHost(opts: Partial<HostProcessOptions> = {}): HostProcess {
  const host = new HostProcess({
    platform: 'fake',
    spawn: () => ({ command: process.execPath, args: [FAKE_HOST] }),
    log: line => logs.push(line),
    ...opts,
  });
  hosts.push(host);
  return host;
}

afterEach(() => {
  for (const host of hosts) host.stop();
  hosts = [];
  logs = [];
});

describe('HostProcess', () => {
  it('resolves start on the ready event and reports its displays', async () => {
    const host = fakeHost();
    expect(host.supported).toBe(false);
    await host.start();
    expect(host.supported).toBe(true);
    expect(host.platform).toBe('fake');
    expect(host.displays()).toEqual([{ id: 'FAKE1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, primary: true }]);
  });

  it('matches concurrent replies to their own calls by id', async () => {
    const host = fakeHost();
    await host.start();
    const [slow, fast] = await Promise.all([host.call('sleep', { ms: 80 }), host.call('echo', { n: 2 })]);
    expect(slow).toEqual({ slept: 80 });
    expect(fast).toEqual({ n: 2 });
  });

  it('starts the host on the first call when start was never called', async () => {
    const host = fakeHost();
    await expect(host.call('echo', { a: 1 })).resolves.toEqual({ a: 1 });
  });

  it('rejects an error reply with its message', async () => {
    const host = fakeHost();
    await expect(host.call('nope')).rejects.toThrow('unknown op');
  });

  it('times a call out without killing the host', async () => {
    const host = fakeHost({ timeouts: { sleep: 50 } });
    await host.start();
    await expect(host.call('sleep', { ms: 200 })).rejects.toThrow('sleep timed out after 50ms');
    await expect(host.call('echo', { still: 'alive' })).resolves.toEqual({ still: 'alive' });
    // The late reply to the timed-out call arrives for an id nobody waits on any more.
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(logs.some(line => line.includes('unknown id'))).toBe(true);
    expect(host.supported).toBe(true);
  });

  it('restarts a wedged host after three timed-out calls in a row', async () => {
    const host = fakeHost({ timeouts: { hang: 30 } });
    const firstPid = await host.call('pid');
    for (let i = 0; i < 3; i++) await expect(host.call('hang')).rejects.toThrow('hang timed out after 30ms');
    expect(host.supported).toBe(false);
    expect(logs).toContain('host restarted: 3 calls in a row timed out');
    await expect(host.call('echo', { fresh: true })).resolves.toEqual({ fresh: true });
    expect(await host.call('pid')).not.toBe(firstPid);
  });

  it('keeps a host whose timeouts are broken up by a reply', async () => {
    const host = fakeHost({ timeouts: { hang: 30 } });
    const firstPid = await host.call('pid');
    for (let i = 0; i < 2; i++) await expect(host.call('hang')).rejects.toThrow('timed out');
    await host.call('echo');
    for (let i = 0; i < 2; i++) await expect(host.call('hang')).rejects.toThrow('timed out');
    expect(host.supported).toBe(true);
    expect(await host.call('pid')).toBe(firstPid);
  });

  it('ignores prototype keys when resolving a timeout', async () => {
    const host = fakeHost();
    await expect(host.call('toString')).rejects.toThrow('unknown op');
  });

  it('rejects the pending call when the host crashes, and the next call restarts it', async () => {
    const host = fakeHost();
    await host.start();
    await expect(host.call('crash')).rejects.toThrow('host exited (code 3)');
    expect(host.supported).toBe(false);
    await expect(host.call('echo', { back: true })).resolves.toEqual({ back: true });
    expect(host.supported).toBe(true);
  });

  it('gives up once it has restarted restartLimit times within a minute', async () => {
    const host = fakeHost({ restartLimit: 2 });
    await host.start();
    await expect(host.call('crash')).rejects.toThrow('host exited');
    await expect(host.call('crash')).rejects.toThrow('host exited'); // restart 1
    await expect(host.call('crash')).rejects.toThrow('host exited'); // restart 2
    await expect(host.call('echo')).rejects.toThrow('host unavailable: restarted too often');
  });

  it('drops a non-JSON line and still delivers the valid reply', async () => {
    const host = fakeHost();
    await expect(host.call('bad')).resolves.toEqual({ after: 'bad' });
    expect(logs.some(line => line.includes('non-JSON') && line.includes('this is not json'))).toBe(true);
  });

  it('stop rejects pending calls and leaves the host unsupported', async () => {
    const host = fakeHost();
    await host.start();
    const pending = host.call('sleep', { ms: 5_000 });
    host.stop();
    await expect(pending).rejects.toThrow('host stopped');
    expect(host.supported).toBe(false);
  });
});
