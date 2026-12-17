import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { RUNS_DIR, ensureDirs } from '../env.js';
import { run } from '../db.js';
import { tasksRouter } from '../routes/tasks.js';
import { makeOwner, makeProject, withApp } from '../test/fixtures.js';
import * as improve from './improve.js';

// The "Generate with AI" path end to end: the HTTP route the form posts to, the
// real improve.startDraft, the real runClaude, a real detached child process.
// Nothing is mocked, because the bug is in what that child is allowed to do -
// improve.test.ts stubs runClaude out and so cannot see it.
//
// The child is fake-claude-registry.mjs, which applies the installed CLI's own
// rule (--allowedTools pre-approves, only --tools narrows the registry) and then
// behaves the way the real editor does in the field once it has the full one.
process.env.FRIDAY_FAKE_CLAUDE = fileURLToPath(new URL('../test/fake-claude-registry.mjs', import.meta.url));
ensureDirs();

// What improve.ts means to give the editor: read the project, propose a ticket.
const READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep'];

// improve.ts caps the editor at three minutes; a repro has to outlast that.
const DRAFT_TIMEOUT_MS = 3 * 60 * 1000;

// startDraft spawns the editor in the project folder, so the folder has to exist.
function newProject(ownerId: number): number {
  const dir = `draft-timeout-${crypto.randomUUID()}`;
  return makeProject({ owner: ownerId, onDisk: true, dir, name: dir }).id;
}

const sleep = (ms: number) =>
  new Promise<void>(r => {
    setTimeout(r, ms);
  });

// The transcript the editor streams into, which is also where the CLI's init line
// (and with it the tool registry it was handed) lands.
function readInit(draftId: number): any {
  const file = path.join(RUNS_DIR, `task-draft-${draftId}.jsonl`);
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e.type === 'system' && e.subtype === 'init') return e;
    } catch {
      /* a partial line; the next read gets it whole */
    }
  }
  return null;
}

async function waitForInit(draftId: number): Promise<any> {
  for (let i = 0; i < 100; i++) {
    const init = readInit(draftId);
    if (init) return init;
    await sleep(100);
  }
  throw new Error('the editor never wrote an init line');
}

// The board is what the human watches; poll it the way the browser does.
async function settled(base: string, projectId: number, draftId: number, timeoutMs: number): Promise<any> {
  const startedAt = Date.now();
  for (;;) {
    const board = await (await fetch(`${base}/api/projects/${projectId}/board`)).json();
    const row = board.drafts.find((d: any) => d.id === draftId);
    if (!row) throw new Error('the draft fell off the board');
    if (row.status !== 'running') return { ...row, elapsed_s: +((Date.now() - startedAt) / 1000).toFixed(1) };
    if (Date.now() - startedAt > timeoutMs) throw new Error(`the draft was still running after ${timeoutMs}ms`);
    await sleep(500);
  }
}

// The root cause. improve.ts passes allowedTools: ['Read','Glob','Grep'] and reads
// as if that were the editor's whole toolbox - the prompt only ever asks it for "a
// quick look at the repositories". The CLI treats the flag as an auto-approve list
// instead, so the editor is also handed Task, Bash, PowerShell, ScheduleWakeup and
// whatever MCP servers the machine has connected, and a single-shot ticket writer
// on a three-minute clock turns into an agent that delegates, waits on the subagent
// and retries shell commands the permission mode denies.
test('the task editor is given the read-only tools it is written for, and nothing else', async () => {
  const owner = makeOwner({ name: 'Owner' }).id;
  const projectId = newProject(owner);
  try {
    await withApp(owner, tasksRouter, async base => {
      const started = await (
        await fetch(`${base}/api/projects/${projectId}/tasks/improve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'login broken', from_scratch: true }),
        })
      ).json();

      const init = await waitForInit(started.id);
      const extra = (init.tools as string[]).filter(t => !READ_ONLY_TOOLS.includes(t));
      assert.deepEqual(extra, [], `the editor was also handed: ${extra.join(', ')}`);

      // Dismissing stops the agent, so a still-running child never outlives the test.
      improve.deleteDraft(started.id);
    });
  } finally {
    run('DELETE FROM projects WHERE id = ?', projectId);
  }
}, 30_000);

// The bug as the human meets it: they press Generate with AI, wait three minutes,
// and the dialog comes back with "That draft failed - the editor failed: stage
// timed out. Everything you wrote is still here, so try again whenever you like."
test(
  "a draft comes back written, not killed by the editor's wall clock",
  async () => {
    const owner = makeOwner({ name: 'Owner' }).id;
    const projectId = newProject(owner);
    try {
      await withApp(owner, tasksRouter, async base => {
        const res = await fetch(`${base}/api/projects/${projectId}/tasks/improve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'login broken',
            description: 'it bounces me back to the login page',
            from_scratch: true,
          }),
        });
        assert.equal(res.status, 202);
        const started = await res.json();

        const done = await settled(base, projectId, started.id, DRAFT_TIMEOUT_MS + 60_000);

        // The safety net holds either way: whatever the editor did, the human's own
        // words are still in the row the dialog reopens.
        assert.equal(done.input.title, 'login broken');
        assert.equal(done.input.description, 'it bounces me back to the login page');

        assert.equal(done.status, 'ready', `the draft ended "${done.status}" after ${done.elapsed_s}s: ${done.error}`);
        assert.ok(done.draft?.title, 'the draft came back with no ticket in it');
      });
    } finally {
      run('DELETE FROM projects WHERE id = ?', projectId);
    }
  },
  DRAFT_TIMEOUT_MS + 120_000,
);
