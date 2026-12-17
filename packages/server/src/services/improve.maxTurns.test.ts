import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { RUNS_DIR, ensureDirs } from '../env.js';
import { run } from '../db.js';
import { makeOwner, makeProject, withApp } from '../test/fixtures.js';
import { tasksRouter } from '../routes/tasks.js';
import { attachmentsRouter } from '../routes/attachments.js';

// "Improve with AI" with a screenshot attached, end to end: the same two HTTP
// calls the new-task form makes (upload the file against a bucket token, then
// POST the draft naming that bucket), the real improve.startDraft, the real
// runClaude, a real detached child process.
//
// The child is fake-claude-turns.mjs, which enforces `--max-turns` the way the
// installed CLI does and spends the number of turns the real editor spent on
// this machine's three screenshot drafts (data/runs/task-draft-{60,61,63}).
process.env.FRIDAY_FAKE_CLAUDE = fileURLToPath(new URL('../test/fake-claude-turns.mjs', import.meta.url));
ensureDirs();

// improve.ts caps the editor at three minutes; a repro has to outlast that.
const DRAFT_TIMEOUT_MS = 3 * 60 * 1000;

// A real PNG header is not needed - nothing decodes it - but the media type is,
// because that is what decides whether the upload is accepted at all.
const SCREENSHOT = Buffer.from('fake-png-bytes-standing-in-for-a-ui-screenshot');

// startDraft spawns the editor in the project folder, so the folder has to exist.
function newProject(ownerId: number): number {
  const dir = `draft-turns-${crypto.randomUUID()}`;
  return makeProject({ owner: ownerId, onDisk: true, dir, name: dir }).id;
}

const sleep = (ms: number) =>
  new Promise<void>(r => {
    setTimeout(r, ms);
  });

// The board is what the human watches; poll it the way the browser does.
async function settled(base: string, projectId: number, draftId: number, timeoutMs: number): Promise<any> {
  const startedAt = Date.now();
  for (;;) {
    const board = await (await fetch(`${base}/api/projects/${projectId}/board`)).json();
    const row = board.drafts.find((d: any) => d.id === draftId);
    if (!row) throw new Error('the draft fell off the board');
    if (row.status !== 'running') return { ...row, elapsed_s: +((Date.now() - startedAt) / 1000).toFixed(1) };
    if (Date.now() - startedAt > timeoutMs) throw new Error(`the draft was still running after ${timeoutMs}ms`);
    await sleep(250);
  }
}

// The editor's own transcript, so a failure can say what the child actually did
// rather than only what the row ended up saying.
function transcript(draftId: number): { turns: number; end: string } {
  const file = path.join(RUNS_DIR, `task-draft-${draftId}.jsonl`);
  let turns = 0,
    end = '(no result line)';
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { turns, end };
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e.type === 'assistant') turns++;
      if (e.type === 'result') {
        end = `${e.subtype}${e.terminal_reason ? ` / ${e.terminal_reason}` : ''}`;
        turns = e.num_turns ?? turns;
      }
    } catch {
      /* a partial line; the next read gets it whole */
    }
  }
  return { turns, end };
}

async function upload(base: string, bucket: string): Promise<void> {
  const res = await fetch(`${base}/api/attachments?owner_kind=bucket&bucket=${bucket}`, {
    method: 'POST',
    headers: { 'content-type': 'image/png', 'x-filename': 'image.png' },
    body: SCREENSHOT,
  });
  assert.equal(res.status, 200, `the upload was refused: ${await res.text()}`);
}

async function startDraft(base: string, projectId: number, body: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${base}/api/projects/${projectId}/tasks/improve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 202);
  return res.json();
}

// The bug as the human meets it: they attach a screenshot of the screen they
// want changed, press Improve with AI, and the dialog comes back with
// "That draft failed - the editor failed: error max turns - terminal reason:
// max_turns - Reached maximum number of turns (10)".
//
// improve.ts spawns the editor with maxTurns: 10 and no resume on exhaustion,
// unlike every workflow stage the runner drives (runner.ts resumes a stage that
// hits its turn budget up to three times without consuming a retry). A
// screenshot spends that budget: turn one opens the image, and the picture of a
// screen then sends the editor looking for that screen in the code, which is
// several more Greps and Globs before it has anything to write the ticket from.
//
// The 64 real transcripts on this machine put numbers on it. The three drafts
// with a file staged beside them finished on turns 10, 11 and 10 - every one at
// or over the ceiling, one of them fatally. Plain drafts sit around 6 turns,
// but their tail reaches the same ceiling: 6 of them also died on max_turns.
// So the screenshot is the amplifier, not the whole story - 10 is set just
// below where the editor actually lands.
test(
  'a draft with a screenshot attached comes back written, not out of turns',
  async () => {
    const owner = makeOwner({ name: 'Owner' }).id;
    const projectId = newProject(owner);
    const bucket = crypto.randomUUID();
    try {
      await withApp(owner, [attachmentsRouter, tasksRouter], async base => {
        await upload(base, bucket);
        const started = await startDraft(base, projectId, {
          title: 'the new task box has a double border',
          description: 'see the screenshot',
          from_scratch: true,
          attachment_bucket: bucket,
        });

        const done = await settled(base, projectId, started.id, DRAFT_TIMEOUT_MS + 60_000);
        const t = transcript(started.id);

        // The safety net holds either way: the human's own words are still in the
        // row the dialog reopens.
        assert.equal(done.input.title, 'the new task box has a double border');

        assert.equal(
          done.status,
          'ready',
          `the draft ended "${done.status}" after ${done.elapsed_s}s (${t.turns} turns, ${t.end}): ${done.error}`,
        );
        assert.ok(done.draft?.title, 'the draft came back with no ticket in it');
      });
    } finally {
      run('DELETE FROM projects WHERE id = ?', projectId);
    }
  },
  DRAFT_TIMEOUT_MS + 120_000,
);

// The control case, and the regression guard for whatever fixes the one above:
// a plain-text draft never went near the turn budget and must not start to.
test(
  'a draft with nothing attached still comes back written',
  async () => {
    const owner = makeOwner({ name: 'Owner' }).id;
    const projectId = newProject(owner);
    try {
      await withApp(owner, [attachmentsRouter, tasksRouter], async base => {
        const started = await startDraft(base, projectId, {
          title: 'the new task box has a double border',
          description: 'the textarea border looks doubled',
          from_scratch: true,
        });

        const done = await settled(base, projectId, started.id, DRAFT_TIMEOUT_MS + 60_000);
        const t = transcript(started.id);
        assert.equal(
          done.status,
          'ready',
          `the draft ended "${done.status}" after ${done.elapsed_s}s (${t.turns} turns, ${t.end}): ${done.error}`,
        );
        assert.ok(done.draft?.title, 'the draft came back with no ticket in it');
      });
    } finally {
      run('DELETE FROM projects WHERE id = ?', projectId);
    }
  },
  DRAFT_TIMEOUT_MS + 120_000,
);
