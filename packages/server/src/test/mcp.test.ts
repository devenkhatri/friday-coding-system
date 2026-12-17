import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Drives the real shim script over stdio against a local fake of the Friday server.

const SHIM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/friday-computer-mcp.mjs');

let server: http.Server;
let base = '';
const seenTokens: (string | undefined)[] = [];
const seenCalls: unknown[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seenTokens.push(req.headers['x-friday-job-token'] as string | undefined);
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/computer/tools') {
        res.end(
          JSON.stringify({ tools: [{ name: 'screen_shot', description: '[low] x', inputSchema: { type: 'object' } }] }),
        );
        return;
      }
      const call = JSON.parse(body) as { name: string };
      seenCalls.push(call);
      if (call.name === 'text') res.end(JSON.stringify({ content: [{ type: 'text', text: 'hi' }], isError: false }));
      else if (call.name === 'image') {
        res.end(JSON.stringify({ content: [{ type: 'image', data: 'QQ==', mimeType: 'image/jpeg' }], isError: false }));
      } else if (call.name === 'bad')
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'nope' }], isError: true }));
      else {
        res.statusCode = 401;
        res.end('{"error":"job token required"}');
      }
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>(r => server.close(() => r())));

function startShim(env: Record<string, string>): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, [SHIM], { env: { ...process.env, ...env }, stdio: 'pipe', windowsHide: true });
}

// Sends one line and waits for the next reply line.
function lines(child: ChildProcessWithoutNullStreams) {
  const queue: string[] = [];
  let waiting: ((l: string) => void) | null = null;
  let buf = '';
  child.stdout.on('data', (d: Buffer) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (waiting) {
        const w = waiting;
        waiting = null;
        w(line);
      } else queue.push(line);
    }
  });
  return {
    ask: (line: string) =>
      new Promise<string>(resolve => {
        if (queue.length) resolve(queue.shift()!);
        else waiting = resolve;
        child.stdin.write(line + '\n');
      }),
  };
}

describe('friday-computer-mcp', () => {
  it('exits 2 when its environment is missing', async () => {
    const child = startShim({ FRIDAY_API_URL: '', FRIDAY_JOB_TOKEN: '' });
    let err = '';
    child.stderr.on('data', d => (err += d));
    const code = await new Promise<number | null>(r => child.on('close', r));
    expect(code).toBe(2);
    expect(err).toContain('FRIDAY_JOB_TOKEN');
  });

  it('speaks the MCP stdio protocol and relays tools to the server with the token', async () => {
    const child = startShim({ FRIDAY_API_URL: base, FRIDAY_JOB_TOKEN: 'tok-1' });
    const { ask } = lines(child);
    const rpc = (id: number, method: string, params?: unknown) =>
      JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const parse = async (line: string) => JSON.parse(await ask(line)) as Record<string, unknown>;

    expect(await parse(rpc(1, 'initialize', { protocolVersion: '2025-03-26' }))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'friday', version: '1' },
      },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    expect(await parse(rpc(2, 'ping'))).toEqual({ jsonrpc: '2.0', id: 2, result: {} });
    expect(await parse(rpc(3, 'tools/list'))).toMatchObject({
      id: 3,
      result: { tools: [{ name: 'screen_shot', description: '[low] x', inputSchema: { type: 'object' } }] },
    });
    expect(await parse(rpc(4, 'tools/call', { name: 'text', arguments: { a: 1 } }))).toEqual({
      jsonrpc: '2.0',
      id: 4,
      result: { content: [{ type: 'text', text: 'hi' }], isError: false },
    });
    expect(await parse(rpc(5, 'tools/call', { name: 'image' }))).toMatchObject({
      result: { content: [{ type: 'image', data: 'QQ==', mimeType: 'image/jpeg' }] },
    });
    expect(await parse(rpc(6, 'tools/call', { name: 'bad' }))).toMatchObject({ result: { isError: true } });
    expect(await parse(rpc(7, 'tools/call', { name: 'other' }))).toEqual({
      jsonrpc: '2.0',
      id: 7,
      result: {
        content: [{ type: 'text', text: 'Friday answered 401: {"error":"job token required"}' }],
        isError: true,
      },
    });
    // a stray response (an id, no method) gets no reply; the next reply is the next request's
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 50, result: {} }) + '\n');
    expect(await parse(rpc(8, 'bogus/method'))).toMatchObject({ id: 8, error: { code: -32601 } });
    expect(await parse('this is not json')).toMatchObject({ id: null, error: { code: -32700 } });
    expect(await parse(rpc(9, 'ping'))).toMatchObject({ id: 9, result: {} });

    expect(seenTokens.every(t => t === 'tok-1')).toBe(true);
    expect(seenCalls[0]).toEqual({ name: 'text', arguments: { a: 1 } });
    expect(seenCalls[1]).toEqual({ name: 'image', arguments: {} });

    child.stdin.end();
    expect(await new Promise<number | null>(r => child.on('close', r))).toBe(0);
  });
});
