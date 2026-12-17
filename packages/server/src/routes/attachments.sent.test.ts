import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { attachmentsRouter } from './attachments.js';
import { tasksRouter } from './tasks.js';
import * as attachments from '../services/attachments.js';
import { makeOwner, makeProject, cleanupProject, withApp } from '../test/fixtures.js';

// Task #114: a file that has already gone out with a message must stop showing
// in the task's chat box. This walks the exact requests the browser makes -
// the New task form's bucket upload, Create, then the Chat tab's attach row
// asking for its list (components/Attachments.tsx, useAttachmentUploads) - so
// what is asserted is what the person sees in the row, not a service call.

// tasksRouter reaches the draft agent through services/claude.js; nothing here
// starts one, but the module still has to load without a real Claude.
vi.mock('../services/claude.js', () => ({ runClaude: vi.fn(), killTree: () => {} }));

const PNG = Buffer.from('89504e470d0a1a0a-not-really-a-png', 'utf8');

// The request the attach row on the Chat tab makes for the files it shows -
// the URL components/Attachments.tsx builds when useAttachmentUploads is asked
// for a pending-only list, which is how TaskComposer mounts its PromptBox.
// This is "what the box shows": if the box is ever given a different list to
// ask for, point this at that one.
async function composerRow(base: string, taskId: number): Promise<string[]> {
  const res = await fetch(`${base}/api/attachments?owner_kind=task&owner_id=${taskId}&kind=input&pending=1`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { attachments: { filename: string }[] };
  return body.attachments.map(a => a.filename);
}

async function upload(base: string, query: string, filename: string): Promise<number> {
  const res = await fetch(`${base}/api/attachments?${query}`, {
    method: 'POST',
    headers: { 'content-type': 'image/png', 'x-filename': filename },
    body: PNG,
  });
  const text = await res.text();
  assert.equal(res.status, 200, `upload of ${filename}: ${text}`);
  return (JSON.parse(text) as { id: number }).id;
}

test('a file attached while filing the task shows on the ask, not in the chat box', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, [attachmentsRouter, tasksRouter], async base => {
      // The New task form uploads against a bucket token before the task exists...
      const bucket = crypto.randomUUID();
      await upload(base, `owner_kind=bucket&bucket=${bucket}`, 'bug-report.png');
      // ...and files the ticket against that token.
      const created = await fetch(`${base}/api/projects/${project.id}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'The menu button is too small', attachment_bucket: bucket }),
      });
      assert.equal(created.status, 200);
      const taskId = ((await created.json()) as { id: number }).id;

      // The thread shows the file on the ask: the task detail carries it.
      const detail = await fetch(`${base}/api/tasks/${taskId}`);
      const { attachments: onTask } = (await detail.json()) as { attachments: { filename: string; kind: string }[] };
      assert.deepEqual(
        onTask.map(a => a.filename),
        ['bug-report.png'],
        'the image is part of the ask, where the thread shows it',
      );

      // The box below the thread has nothing queued: the image already went
      // out, with the ask.
      assert.deepEqual(await composerRow(base, taskId), [], 'the attach row is for the next message, not the ask');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a file attached to the box goes out with the message and leaves the row, while runs still get it', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, [attachmentsRouter, tasksRouter], async base => {
      const created = await fetch(`${base}/api/projects/${project.id}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'The menu button is too small' }),
      });
      const taskId = ((await created.json()) as { id: number }).id;

      // Attached in the box: queued for the next message, so the row shows it.
      await upload(base, `owner_kind=task&owner_id=${taskId}`, 'diff.png');
      assert.deepEqual(await composerRow(base, taskId), ['diff.png'], 'staged: the row shows what will go out');

      // Send. On a task with no runs, Send adds to the task (taskChat 'spec').
      const said = await fetch(`${base}/api/tasks/${taskId}/say`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'this is what I see', mode: 'send' }),
      });
      assert.equal(said.status, 200, await said.text());

      // Sent: the row clears, and the file does not come back on the next fetch.
      assert.deepEqual(await composerRow(base, taskId), [], 'sent: the row is empty again');
      assert.deepEqual(await composerRow(base, taskId), [], 'and stays empty');

      // What a run reads is unchanged: every input file the task ever had
      // (services/runner/prompts.ts stages attachments.listFor(...) kind input).
      assert.deepEqual(
        attachments
          .listFor('task', taskId)
          .filter(a => a.kind === 'input')
          .map(a => a.filename),
        ['diff.png'],
        'the task still owns the file for every later run',
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});
