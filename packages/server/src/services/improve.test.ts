import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import crypto from 'node:crypto';
import { PROJECTS_DIR } from '../env.js';
import { insert, one, run } from '../db.js';
import { bus } from '../sse.js';
import { nowIso } from '../util.js';
import { makeLabel, makeOwner, makeProject, makeRepo, makeWorkflow, mockClaude } from '../test/fixtures.js';
import type { ClaudeResult } from './claude.js';
import * as attachments from './attachments.js';
import * as docs from './docs.js';
import * as improve from './improve.js';

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

const cancel = vi.fn();

function mockReply(result: Partial<ClaudeResult>, hold?: Promise<void>) {
  runClaude.mockReturnValueOnce({
    promise: (hold ?? Promise.resolve()).then(() => ({ ok: true, ...result })),
    cancel,
  });
}

const marker = (draft: unknown) => `Here is the rewrite.\n\nFRIDAY_TASK_DRAFT ${JSON.stringify(draft)}`;

beforeEach(() => {
  runClaude.mockReset();
  cancel.mockReset();
});

// startDraft returns the moment the row exists; the agent finishes later, so every
// assertion about the result waits for the row to leave 'running'.
async function settled(id: number): Promise<any> {
  return vi.waitFor(() => {
    const d = improve
      .listDrafts(one<any>('SELECT project_id FROM task_drafts WHERE id = ?', id)!.project_id)
      .find(x => x.id === id);
    assert.ok(d && d.status !== 'running', 'draft is still running');
    return d;
  });
}

// startDraft spawns an agent in the project folder, so the folder has to exist.
function newProject(): { id: number; dir: string } {
  const dir = `improve-${crypto.randomUUID()}`;
  const owner = makeOwner({ name: 'Owner' });
  const project = makeProject({ owner: owner.id, onDisk: true, dir, name: dir });
  return { id: project.id, dir: project.dir };
}

const cleanup = (projectId: number) => run('DELETE FROM projects WHERE id = ?', projectId);

// A promise the test resolves to let a held agent turn finish.
function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>(r => {
    release = r;
  });
  return { promise, release };
}

test('an empty draft never reaches the agent', async () => {
  const project = newProject();
  try {
    assert.throws(
      () => improve.startDraft(project.id, null, { title: '  ', description: '' }),
      /title or a description/,
    );
    assert.equal(runClaude.mock.calls.length, 0);
  } finally {
    cleanup(project.id);
  }
});

// The whole point of the detached flow: the caller is answered before the agent has
// written a word, so nothing in the browser is blocked while it works.
test('the draft is recorded and returned before the agent finishes', async () => {
  const project = newProject();
  const hold = deferred();
  try {
    mockReply({ resultText: marker({ title: 'A title', description: 'A description' }) }, hold.promise);
    const started = improve.startDraft(project.id, null, { description: 'login broken', from_scratch: true });

    assert.equal(started.status, 'running');
    assert.equal(started.from_scratch, true);
    assert.equal(started.input!.description, 'login broken');
    assert.equal(started.draft, null);

    hold.release();
    const done = await settled(started.id);
    assert.equal(done.status, 'ready');
    assert.equal(done.draft.title, 'A title');
  } finally {
    cleanup(project.id);
  }
});

test('the whole draft comes back, with the human draft as context in the prompt', async () => {
  const project = newProject();
  // The model may still answer repo_ids on the old wire shape; nothing reads it
  // any more, so it must not leak onto the draft (see the "never a guess" tests below).
  const repo = makeRepo(project.id).id;
  const bug = makeLabel(project.id, { name: 'bug' }).id;
  try {
    mockReply({
      resultText: marker({
        title: 'Fix the login redirect loop',
        description: '## Context\nUsers bounce between /login and /.',
        priority: 'P0',
        workflow_id: null,
        repo_ids: [repo],
        touches: ['backend'],
        label_ids: [bug],
      }),
      costUsd: 0.02,
    });
    const started = improve.startDraft(project.id, null, { title: 'login broken', priority: 'P2' });
    const done = await settled(started.id);

    assert.equal(done.draft.title, 'Fix the login redirect loop');
    assert.match(done.draft.description, /redirect loop|bounce/);
    assert.equal(done.draft.priority, 'P0');
    assert.deepEqual(done.draft.repo_ids, [], 'no repo was picked up front, so none survives the agent either');
    assert.deepEqual(done.draft.label_ids, [bug]);
    assert.equal(done.cost_usd, 0.02);

    const [opts] = runClaude.mock.calls[0];
    assert.equal(opts.cwd, path.join(PROJECTS_DIR, project.dir));
    assert.match(opts.prompt, /login broken/);
    assert.match(opts.prompt, /FRIDAY_TASK_DRAFT/);
  } finally {
    cleanup(project.id);
  }
});

// Task #104: Redraft on the review form sends the human's note on what to fix
// alongside the draft it is reacting to, separate from the draft fields
// themselves so the model reads it as an instruction rather than a rewrite.
test('a redraft carries the feedback in the prompt as the reason for the rewrite', async () => {
  const project = newProject();
  try {
    mockReply({ resultText: marker({ title: 'A shorter title', description: 'A tighter description' }) });
    await settled(
      improve.startDraft(project.id, null, {
        title: 'A title',
        description: 'A description',
        feedback: 'Make the title shorter and drop the acceptance criteria section',
      }).id,
    );

    const [opts] = runClaude.mock.calls[0];
    assert.match(opts.prompt, /## Redraft this/);
    assert.match(opts.prompt, /Make the title shorter and drop the acceptance criteria section/);
  } finally {
    cleanup(project.id);
  }
});

test('no feedback means no redraft section in the prompt', async () => {
  const project = newProject();
  try {
    mockReply({ resultText: marker({ title: 'A title', description: 'A description' }) });
    await settled(improve.startDraft(project.id, null, { title: 'something' }).id);

    const [opts] = runClaude.mock.calls[0];
    assert.doesNotMatch(opts.prompt, /## Redraft this/);
  } finally {
    cleanup(project.id);
  }
});

// Task creation plan step 1: the prompt marks which workflow start_task and
// /tasks/:id/start would pick for this ticket, so the agent knows to keep it
// rather than guessing at the alphabetically-first one.
test('the prompt marks the project default workflow, not the alphabetically-first one', async () => {
  const project = newProject();
  const bugfix = makeWorkflow(project.id, { name: 'Bugfix' });
  const feature = makeWorkflow(project.id, { name: 'Feature' });
  try {
    mockReply({ resultText: marker({ title: 'A title', description: 'A description' }) });
    await settled(improve.startDraft(project.id, null, { title: 'something' }).id);

    const [opts] = runClaude.mock.calls[0];
    assert.match(opts.prompt, new RegExp(`${feature.id} - Feature \\(project default\\)`));
    assert.doesNotMatch(opts.prompt, new RegExp(`${bugfix.id} - Bugfix \\(project default\\)`));
  } finally {
    cleanup(project.id);
  }
});

// ---------- product tasks plan step 3c: "the drafter knows the product" ----------

// A repo_context row with only the manifest column populated - the other columns
// are the ones services/repoContext.ts fills in when it actually scans a
// repository, which these tests never do; they only need the manifest to reach
// the drafter's prompt the way a sync would have left it.
function makeManifest(repoId: number, manifest: string): void {
  insert('repo_context', {
    repo_id: repoId,
    inventory: '{}',
    digest: null,
    fingerprint: '',
    conventions_hash: '',
    synced_at: nowIso(),
    cost_usd: 0,
    error: null,
    manifest,
    manifest_hash: 'h',
  });
}

test("the prompt carries the product's repositories, each with its role and, when it has one, its manifest", async () => {
  const project = newProject();
  const backend = makeRepo(project.id, { name: 'backend', role: 'backend' });
  makeRepo(project.id, { name: 'web', role: 'web' });
  makeRepo(project.id, { name: 'infra' }); // no role proposed or set yet
  makeManifest(backend.id, 'POST /login - request LoginRequest - response LoginResponse');
  try {
    mockReply({ resultText: marker({ title: 'A title', description: 'A description' }) });
    await settled(improve.startDraft(project.id, null, { title: 'something' }).id);

    const [opts] = runClaude.mock.calls[0];
    assert.match(opts.prompt, /## The product's repositories/);
    assert.match(opts.prompt, /backend: backend - the backend service/);
    assert.match(opts.prompt, /POST \/login - request LoginRequest - response LoginResponse/);
    assert.match(opts.prompt, /web: web - the web application/);
    assert.match(opts.prompt, /infra: role not set/);
    assert.match(opts.prompt, /Describe the change in product terms/);
    // More than one repository: naming one in the ticket would be Friday deciding
    // scope up front, exactly what the plan forbids.
    assert.match(opts.prompt, /Never name a repository, a folder, or a file/);
  } finally {
    cleanup(project.id);
  }
});

test('a single-repository project gets the same block, minus the sentence with nothing to forbid', async () => {
  const project = newProject();
  makeRepo(project.id, { name: 'solo', role: 'backend' });
  try {
    mockReply({ resultText: marker({ title: 'A title', description: 'A description' }) });
    await settled(improve.startDraft(project.id, null, { title: 'something' }).id);

    const [opts] = runClaude.mock.calls[0];
    assert.match(opts.prompt, /## The product's repositories/);
    assert.match(opts.prompt, /solo: backend - the backend service/);
    assert.match(opts.prompt, /Describe the change in product terms/);
    assert.doesNotMatch(opts.prompt, /Never name a repository/);
  } finally {
    cleanup(project.id);
  }
});

// "touches" naming more than one role used to move the draft onto the retired
// "Cross-repo change" builtin. Feature covers multi-repository work now, so the
// model's own pick stands whatever the roles say.
test("a cross-repo answer on a multi-repository project keeps the model's own workflow pick", async () => {
  const project = newProject();
  makeRepo(project.id, { name: 'backend', role: 'backend' });
  makeRepo(project.id, { name: 'web', role: 'web' });
  const feature = makeWorkflow(project.id, { name: 'Feature' });
  try {
    mockReply({
      resultText: marker({
        title: 'A title',
        description: 'A description',
        workflow_id: feature.id,
        touches: ['backend', 'web'],
      }),
    });
    const done = await settled(improve.startDraft(project.id, null, { title: 'something' }).id);
    assert.equal(done.draft.workflow_id, feature.id);
  } finally {
    cleanup(project.id);
  }
});

test("the draft's repo list stays empty when the agent guesses one, with nothing picked up front", async () => {
  const project = newProject();
  const guessed = makeRepo(project.id, { name: 'guessed' }).id;
  try {
    mockReply({
      resultText: marker({ title: 'A title', description: 'A description', repo_ids: [guessed] }),
    });
    const done = await settled(improve.startDraft(project.id, null, { title: 'something' }).id);
    assert.deepEqual(done.draft.repo_ids, []);
  } finally {
    cleanup(project.id);
  }
});

test('an explicit repo_id survives as an override; the agent cannot add or replace it', async () => {
  const project = newProject();
  const chosen = makeRepo(project.id, { name: 'chosen' }).id;
  const guessed = makeRepo(project.id, { name: 'guessed' }).id;
  try {
    mockReply({
      resultText: marker({ title: 'A title', description: 'A description', repo_ids: [guessed] }),
    });
    const done = await settled(improve.startDraft(project.id, null, { title: 'something', repo_id: chosen }).id);
    assert.deepEqual(done.draft.repo_ids, [chosen]);
  } finally {
    cleanup(project.id);
  }
});

test('ids the project does not own are dropped, not trusted', async () => {
  const project = newProject();
  const other = newProject();
  const foreignRepo = makeRepo(other.id).id;
  const foreignLabel = makeLabel(other.id, { name: 'foreign' }).id;
  try {
    mockReply({
      resultText: marker({
        title: 'A title',
        description: 'A description',
        priority: 'P1',
        workflow_id: 9999,
        repo_ids: [foreignRepo],
        label_ids: [foreignLabel],
      }),
    });
    const done = await settled(improve.startDraft(project.id, null, { title: 'something' }).id);
    assert.equal(done.draft.workflow_id, null);
    assert.deepEqual(done.draft.repo_ids, []);
    assert.deepEqual(done.draft.label_ids, []);
  } finally {
    cleanup(project.id);
    cleanup(other.id);
  }
});

test('fields the agent leaves out or garbles fall back to the human draft', async () => {
  const project = newProject();
  try {
    mockReply({ resultText: marker({ description: '   ', priority: 'URGENT' }) });
    const started = improve.startDraft(project.id, null, { title: 'keep me', description: 'and me', priority: 'P3' });
    const done = await settled(started.id);
    assert.equal(done.draft.title, 'keep me');
    assert.equal(done.draft.description, 'and me');
    assert.equal(done.draft.priority, 'P3');
  } finally {
    cleanup(project.id);
  }
});

// docs/workflow-simplification-plan.md, Phase 3: the drafter proposes how much
// thinking the ticket is worth and one line saying why. It is a proposal - the
// form shows it as a chip the person can change - so a missing or invented level
// must land on standard rather than fail the draft.
test('the drafter proposes an effort level and a reason, and a missing or junk one reads as standard', async () => {
  const project = newProject();
  try {
    mockReply({
      resultText: marker({
        title: 'Rework the scheduler',
        description: 'Three subsystems change.',
        effort_level: 'DEEP',
        effort_reason: 'It spans the scheduler, the runner and the board.',
      }),
    });
    const deep = await settled(improve.startDraft(project.id, null, { description: 'scheduler is wrong' }).id);

    mockReply({ resultText: marker({ title: 'Fix the typo', effort_level: 'enormous' }) });
    const junk = await settled(improve.startDraft(project.id, null, { description: 'typo' }).id);

    mockReply({ resultText: marker({ title: 'Fix the other typo' }) });
    const absent = await settled(improve.startDraft(project.id, null, { description: 'another typo' }).id);

    assert.deepEqual(
      {
        deep: [deep.draft.effort_level, deep.draft.effort_reason],
        junk: junk.draft.effort_level,
        absent: absent.draft.effort_level,
        asked: /effort_level: one word, one of light, standard, deep/.test(runClaude.mock.calls[0][0].prompt),
      },
      {
        deep: ['deep', 'It spans the scheduler, the runner and the board.'],
        junk: 'standard',
        absent: 'standard',
        asked: true,
      },
    );
  } finally {
    cleanup(project.id);
  }
});

// A failure is a row the human can reopen, not a lost minute: their own words are
// still in it, so trying again costs them nothing.
test('a reply without the marker fails the draft and keeps what the human wrote', async () => {
  const project = newProject();
  try {
    mockReply({ resultText: 'I had a think about it but forgot the marker.' });
    const done = await settled(improve.startDraft(project.id, null, { title: 'something' }).id);
    assert.equal(done.status, 'error');
    assert.match(done.error, /no usable draft/);
    assert.equal(done.input.title, 'something');
    assert.equal(done.draft, null);
  } finally {
    cleanup(project.id);
  }
});

// Task #88: the files attached before the ticket exists are held against a bucket
// token that only the press of Generate knew about. If the row does not carry it, a
// draft handed back after a failure has no way to find them again, and everything the
// human uploaded is orphaned in the store the moment the agent fails.
test('a failed draft still knows the bucket its attachments are held in', async () => {
  const project = newProject();
  const bucket = crypto.randomUUID();
  try {
    attachments.save({
      data: Buffer.from('%PDF-1.4 fake'),
      filename: 'spec.pdf',
      mediaType: 'application/pdf',
      ownerKind: 'bucket',
      bucket,
      userId: null,
    });
    runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: false, error: 'boom' } as ClaudeResult), cancel });
    const started = improve.startDraft(project.id, null, { description: 'login broken', from_scratch: true }, bucket);
    const done = await settled(started.id);

    assert.equal(done.status, 'error');
    // The file itself is still in the store...
    assert.equal(attachments.listBucket(bucket).length, 1, 'the upload should survive the failure');
    // ...and both the just-started and the failed row hand the token back, so a retry can find it.
    assert.equal(started.attachment_bucket, bucket);
    assert.equal(done.attachment_bucket, bucket);
  } finally {
    run(`DELETE FROM attachments WHERE bucket = ?`, bucket);
    cleanup(project.id);
  }
});

test('an agent failure surfaces on the draft', async () => {
  const project = newProject();
  try {
    runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: false, error: 'boom' } as ClaudeResult), cancel });
    const done = await settled(improve.startDraft(project.id, null, { title: 'something' }).id);
    assert.equal(done.status, 'error');
    assert.match(done.error, /boom/);
  } finally {
    cleanup(project.id);
  }
});

// The board matches live activity to the row it belongs to, and shows the last step to
// a tab that only just opened - which is what makes a reload mid-draft harmless.
test("the editor's activity streams back under the draft it belongs to", async () => {
  const project = newProject();
  const seen: any[] = [];
  const onDraftEvent = (p: any) => seen.push(p);
  bus.on('draft_event', onDraftEvent);
  const hold = deferred();
  try {
    mockReply({ resultText: marker({ title: 'A title', description: 'A description' }) }, hold.promise);
    const started = improve.startDraft(project.id, null, { title: 'something' });
    const [opts] = runClaude.mock.calls[0];
    opts.onEvent({ type: 'tool', name: 'Read', detail: 'ghp_0123456789abcdefghij0123456789' });

    assert.equal(seen.length, 1);
    assert.equal(seen[0].draft_id, started.id);
    assert.equal(seen[0].project_id, project.id);
    assert.equal(seen[0].event.name, 'Read');
    // Same rule as run and chat transcripts: secrets never reach a browser.
    assert.equal(seen[0].event.detail, 'gh_[redacted]');

    // Replayed to whoever asks for the board next, not only to whoever was listening.
    const running = improve.listDrafts(project.id).find(d => d.id === started.id);
    assert.equal(running!.last_event!.name, 'Read');

    hold.release();
    const done = await settled(started.id);
    assert.equal(done.last_event, null);
  } finally {
    bus.off('draft_event', onDraftEvent);
    cleanup(project.id);
  }
});

// The voice assistant's proactive announcer (6.2) only sees the SSE bus, not the
// database, so the transition to 'ready' has to carry enough of itself to announce
// without a round trip: the draft id, the project it belongs to, and its title.
test('a draft reaching "ready" emits its own event with id, project and title', async () => {
  const project = newProject();
  const seen: any[] = [];
  const onDraftEvent = (p: any) => seen.push(p);
  bus.on('draft_event', onDraftEvent);
  try {
    mockReply({ resultText: marker({ title: 'Fix the login bug', description: 'A description' }) });
    const started = improve.startDraft(project.id, null, { title: 'something' });
    await settled(started.id);

    const readyEvent = seen.find(e => e.event?.type === 'ready');
    assert.ok(readyEvent, 'no ready event was emitted');
    assert.equal(readyEvent.draft_id, started.id);
    assert.equal(readyEvent.project_id, project.id);
    assert.equal(readyEvent.event.title, 'Fix the login bug');
  } finally {
    bus.off('draft_event', onDraftEvent);
    cleanup(project.id);
  }
});

test('dismissing a draft stops the agent and takes the row off the board', async () => {
  const project = newProject();
  const hold = deferred();
  try {
    mockReply({ resultText: marker({ title: 'A title', description: 'A description' }) }, hold.promise);
    const started = improve.startDraft(project.id, null, { title: 'something' });
    improve.deleteDraft(started.id);
    assert.equal(cancel.mock.calls.length, 1);
    assert.deepEqual(improve.listDrafts(project.id), []);

    // The turn still lands eventually; it must not resurrect the row.
    hold.release();
    await vi.waitFor(() => assert.equal(runClaude.mock.results.length, 1));
    assert.deepEqual(improve.listDrafts(project.id), []);
  } finally {
    cleanup(project.id);
  }
});

// Past this many in flight, a human has stopped reviewing drafts and started a queue;
// starting another only buries them further.
test('a sixth running draft is refused until one of the first five is reviewed', async () => {
  const project = newProject();
  try {
    for (let i = 0; i < 5; i++) {
      insert('task_drafts', {
        project_id: project.id,
        status: 'running',
        from_scratch: 0,
        input: JSON.stringify({
          title: `draft ${i}`,
          description: '',
          priority: 'P2',
          workflow_id: null,
          repo_id: null,
          label_ids: [],
        }),
        draft: null,
        error: null,
        cost_usd: 0,
        created_by: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      });
    }
    assert.throws(() => improve.startDraft(project.id, null, { title: 'one too many' }), /already being written/);
    assert.equal(runClaude.mock.calls.length, 0);
  } finally {
    cleanup(project.id);
  }
});

// A crash cannot leave a spinner running forever: the child is gone with the process.
test('a draft left running by a restart is recovered as an error', async () => {
  const project = newProject();
  try {
    insert('task_drafts', {
      project_id: project.id,
      status: 'running',
      from_scratch: 1,
      input: JSON.stringify({
        title: '',
        description: 'orphan',
        priority: 'P2',
        workflow_id: null,
        repo_id: null,
        label_ids: [],
      }),
      draft: null,
      error: null,
      cost_usd: 0,
      created_by: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    });
    improve.recoverOrphanDrafts();
    const [row] = improve.listDrafts(project.id);
    assert.equal(row.status, 'error');
    assert.match(String(row.error), /restart/);
  } finally {
    cleanup(project.id);
  }
});

// Task #92. A file attached while the ticket is still being drafted has nothing to
// own it yet, so it is uploaded against a bucket token the form mints. "Generate with
// AI" hands that token to the agent - and that is the last anyone sees of it: the row
// does not record it, so the review form the draft comes back through cannot ask for
// those files, and the ticket is filed against a bucket that holds nothing.

const attach = (bucket: string, filename: string, mediaType: string) =>
  attachments.save({
    data: Buffer.from(`bytes-of-${filename}`),
    filename,
    mediaType,
    ownerKind: 'bucket',
    bucket,
    userId: null,
  });

// The half that already works: the agent writing the ticket can open the files.
test("a file attached while drafting is staged into the editor's prompt", async () => {
  const project = newProject();
  const bucket = crypto.randomUUID();
  try {
    attach(bucket, 'bug-shot.png', 'image/png');
    mockReply({ resultText: marker({ title: 'A title', description: 'A description' }) });
    await settled(improve.startDraft(project.id, null, { description: 'login broken' }, bucket).id);

    const [opts] = runClaude.mock.calls[0];
    assert.match(opts.prompt, /## Attached files/);
    assert.match(opts.prompt, /bug-shot\.png/);
  } finally {
    cleanup(project.id);
  }
});

// The half that does not: nothing hands the token on, so the form the draft returns
// through has no way back to the files it was written from.
test('a finished draft hands its attachment bucket back to the review form', async () => {
  const project = newProject();
  const bucket = crypto.randomUUID();
  try {
    attach(bucket, 'bug-shot.png', 'image/png');
    attach(bucket, 'bug-spec.pdf', 'application/pdf');
    mockReply({ resultText: marker({ title: 'A title', description: 'A description' }) });
    const done = await settled(improve.startDraft(project.id, null, { description: 'login broken' }, bucket).id);

    assert.equal(done.status, 'ready');
    assert.equal(done.attachment_bucket, bucket);
  } finally {
    cleanup(project.id);
  }
});

// What that costs the human: the ticket they press Create on has no files on it, and
// the ones they attached sit in a bucket nothing points at any more.
test('the task created from a draft owns the files attached while it was drafted', async () => {
  const project = newProject();
  const bucket = crypto.randomUUID();
  let taskId = 0;
  try {
    attach(bucket, 'bug-shot.png', 'image/png');
    attach(bucket, 'bug-spec.pdf', 'application/pdf');
    mockReply({ resultText: marker({ title: 'A title', description: 'A description' }) });
    const done = await settled(improve.startDraft(project.id, null, { description: 'login broken' }, bucket).id);

    // Create files the ticket against whatever bucket the draft carries back.
    taskId = insert('tasks', {
      project_id: project.id,
      parent_id: null,
      title: done.draft.title,
      description: done.draft.description,
      status: 'backlog',
      priority: done.draft.priority,
      assignee_id: null,
      workflow_id: null,
      due_date: null,
      position: 0,
      created_by: null,
      created_at: nowIso(),
      updated_at: null,
    });
    attachments.adopt(String(done.attachment_bucket ?? ''), 'task', taskId);

    assert.deepEqual(
      attachments
        .listFor('task', taskId)
        .map(a => a.filename)
        .sort(),
      ['bug-shot.png', 'bug-spec.pdf'],
    );
    // Nothing is left orphaned in the holding pen either.
    assert.equal(
      one<{ c: number }>(`SELECT COUNT(*) c FROM attachments WHERE owner_kind = 'bucket' AND bucket = ?`, bucket)!.c,
      0,
    );
  } finally {
    if (taskId) run('DELETE FROM attachments WHERE owner_kind = ? AND owner_id = ?', 'task', taskId);
    run('DELETE FROM attachments WHERE bucket = ?', bucket);
    cleanup(project.id);
  }
});

// ---------- task creation plan step 4: the dashboard's draft heading ----------

const draftRow = (input: Record<string, unknown>, draft: Record<string, unknown> | null) => ({
  input: JSON.stringify(input),
  draft: draft ? JSON.stringify(draft) : null,
});

test('draftHeading falls back through the agent title, the human title, the first description line, to a placeholder', () => {
  assert.equal(
    improve.draftHeading(draftRow({ title: 'typed title', description: 'x' }, { title: 'agent title' })),
    'agent title',
    "the agent's own title wins once it has written one",
  );
  assert.equal(
    improve.draftHeading(draftRow({ title: 'typed title', description: 'x' }, { title: '' })),
    'typed title',
    'an empty agent title falls back to what the human typed',
  );
  assert.equal(
    improve.draftHeading(draftRow({ title: '', description: '\n  \nfirst real line\nmore' }, null)),
    'first real line',
    'no title anywhere falls back to the first non-empty description line',
  );
  assert.equal(
    improve.draftHeading(draftRow({ title: '', description: 'x'.repeat(80) }, null)),
    `${'x'.repeat(57)}...`,
    'a line past 60 characters is clipped, same as the board row',
  );
  assert.equal(
    improve.draftHeading(draftRow({ title: '', description: '' }, null)),
    'New ticket',
    'nothing at all falls back to a plain placeholder',
  );
});

// A draft that names a document with @doc:<slug> hands it to the editor as a file,
// so the ticket is written from the spec rather than from its name.
test('a draft that names a document hands it to the editor as a file', async () => {
  const project = newProject();
  try {
    docs.createNote(project.id, {
      title: 'API spec',
      description: 'What the API returns',
      content: '# API',
      userId: null,
    });
    mockReply({ resultText: marker({ title: 'A title', description: 'A description' }) });
    await settled(
      improve.startDraft(project.id, null, { description: 'implement the client for @doc:api-spec' }, null).id,
    );

    const [opts] = runClaude.mock.calls[0];
    assert.match(opts.prompt, /## Referenced documents/);
    assert.match(opts.prompt, /- @doc:api-spec: .*api-spec\.md - API spec - What the API returns \(text\/markdown\)/);
  } finally {
    cleanup(project.id);
  }
});
