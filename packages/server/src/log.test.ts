import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { log, setLevel } from './log.js';

describe('log', () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    setLevel('info');
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    setLevel('info');
  });

  it('sends info and debug to stdout, warn and error to stderr', () => {
    log.info('hello');
    log.warn('careful');
    log.error('boom');
    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    expect(stderrSpy).toHaveBeenCalledTimes(2);
  });

  it('filters out levels below the current threshold', () => {
    setLevel('warn');
    log.info('hidden');
    log.debug('hidden too');
    log.warn('shown');
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledTimes(1);
  });

  it('shows debug once the level is lowered to debug', () => {
    setLevel('debug');
    log.debug('now visible');
    expect(stdoutSpy).toHaveBeenCalledTimes(1);
  });

  it('filters out debug under the default info level', () => {
    log.debug('not visible by default');
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('serializes an Error as message plus stack', () => {
    const err = new Error('kaboom');
    log.error('failed', err);
    const line = stderrSpy.mock.calls[0][0] as string;
    expect(line).toContain('kaboom');
    expect(line).toContain(err.stack!.split('\n')[0]);
  });

  it('JSON-serializes plain data on the same line', () => {
    log.info('payload', { a: 1 });
    const line = stdoutSpy.mock.calls[0][0] as string;
    expect(line).toContain('{"a":1}');
  });

  it('omits the data segment when none is given', () => {
    log.info('no data');
    const line = stdoutSpy.mock.calls[0][0] as string;
    expect(line.trim().endsWith('no data')).toBe(true);
  });

  it('includes an ISO timestamp and the level name', () => {
    log.warn('watch out');
    const line = stderrSpy.mock.calls[0][0] as string;
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z WARN watch out/);
  });
});
