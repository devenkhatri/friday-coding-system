#!/usr/bin/env node
import readline from 'node:readline';

// friday-computer-mcp: the MCP stdio server the operator's Claude Code session
// talks to (docs/cognitive-architecture-plan.md). Dependency-free on purpose.
// It holds no policy: every tool list and tool call goes to the Friday server
// with the job's token, which decides, audits and runs it.
//
// Env: FRIDAY_API_URL (e.g. http://127.0.0.1:4520) and FRIDAY_JOB_TOKEN.
// Transport: newline-delimited JSON-RPC 2.0 on stdin and stdout.

const API = process.env.FRIDAY_API_URL;
const TOKEN = process.env.FRIDAY_JOB_TOKEN;

if (!API || !TOKEN) {
  process.stderr.write('friday-computer-mcp: FRIDAY_API_URL and FRIDAY_JOB_TOKEN are required\n');
  process.exit(2);
}

const headers = { 'x-friday-job-token': TOKEN };

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

function failure(id, code, message) {
  send({ id, error: { code, message } });
}

// A server answer that is not 2xx becomes a tool result the model can read,
// never a transport error.
function errorResult(status, body) {
  return { content: [{ type: 'text', text: `Friday answered ${status}: ${body}` }], isError: true };
}

async function listTools() {
  const res = await fetch(`${API}/api/computer/tools`, { headers });
  if (!res.ok) throw new Error(`Friday answered ${res.status}: ${await res.text()}`);
  const body = await res.json();
  return { tools: body.tools };
}

async function callTool(params) {
  try {
    const res = await fetch(`${API}/api/computer/call`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ name: params?.name, arguments: params?.arguments ?? {} }),
    });
    if (!res.ok) return errorResult(res.status, await res.text());
    return await res.json();
  } catch (err) {
    return { content: [{ type: 'text', text: `Friday could not be reached: ${err.message}` }], isError: true };
  }
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // a notification
  if (typeof method !== 'string') return; // a stray response: nothing to answer
  try {
    if (method === 'initialize') {
      send({
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'friday', version: '1' },
        },
      });
    } else if (method === 'ping') {
      send({ id, result: {} });
    } else if (method === 'tools/list') {
      send({ id, result: await listTools() });
    } else if (method === 'tools/call') {
      send({ id, result: await callTool(params) });
    } else {
      failure(id, -32601, `method not found: ${method}`);
    }
  } catch (err) {
    failure(id, -32603, err.message);
  }
}

const pending = new Set();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', line => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    failure(null, -32700, 'parse error');
    return;
  }
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    failure(null, -32600, 'invalid request');
    return;
  }
  const p = handle(msg).finally(() => pending.delete(p));
  pending.add(p);
});

// stdin ending is the end of the session: let calls in flight answer, then exit.
rl.on('close', () => {
  Promise.allSettled([...pending]).then(() => process.exit(0));
});
