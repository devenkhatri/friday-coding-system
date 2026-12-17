import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Task #141: the Chat tab's stage strip, status lines, tool rows, stage box and
// the task dialog's size.
export default async ({ flow }) =>
  flow(
    'The redesigned Chat tab: stage steps, attachments from the stage box, no box on a done task',
    async ({ page, step, context }) => {
      await page.goto('/');

      // A fresh database shows first-run setup; one this flow (or another) already
      // set up shows the login screen instead.
      await step('Sign in, creating the owner account on first run', async () => {
        const setupHeading = page.getByRole('heading', { name: 'Set up Friday' });
        const loginHeading = page.getByRole('heading', { name: 'Welcome back' });
        await setupHeading.or(loginHeading).waitFor();
        if (await setupHeading.isVisible()) {
          await page.getByLabel('Your name').fill('Dana Lee');
          await page.getByLabel('Email').fill('dana@example.com');
          await page.getByLabel('Password').fill('password123');
          await page.getByRole('button', { name: 'Create workspace' }).click();
        } else {
          await page.getByLabel('Email').fill('dana@example.com');
          await page.getByLabel('Password').fill('password123');
          await page.getByRole('button', { name: 'Sign in' }).click();
        }
      });

      await step('Open a project, creating the demo project if none exists yet', async () => {
        const goToFriday = page.getByRole('button', { name: 'Go to Friday' });
        const demoButton = page.getByRole('button', { name: 'Create demo project' });
        const projectLink = page.locator('a[href^="/projects/"][href$="/board"]').first();
        await goToFriday.or(demoButton).or(projectLink).waitFor();
        if (await goToFriday.isVisible()) {
          await goToFriday.click();
          await demoButton.or(projectLink).waitFor();
        }
        if (await demoButton.isVisible()) await demoButton.click();
        else await projectLink.click();
        await page.getByRole('button', { name: 'New task' }).waitFor();
      });

      const stamp = Date.now();
      const working = `Tidy the settings page ${stamp}`;
      const finished = `Rename the export button ${stamp}`;
      const ids = {};

      // A stage chat only exists once the runner has run stages, which here would
      // mean a real agent. So each task gets the run the runner would have left,
      // written the way the runner writes it: the runs row, and the run's event
      // file beside the database. No run is ever left 'running' - the stopped run
      // is 'waiting', which nothing picks up by itself.
      await step('Give one task a stopped run and one a finished, done run', async () => {
        const projectId = /\/projects\/(\d+)\//.exec(new URL(page.url()).pathname)?.[1];
        if (!projectId) throw new Error(`expected the URL to name the project, got ${page.url()}`);
        ids.project = projectId;
        const detail = await json(context, 'get', `/api/projects/${projectId}`);
        const repoId = detail.repos[0]?.id ?? null;
        const dataDir = path.resolve(detail.project.path, '..', '..');

        for (const [key, title] of [
          ['working', working],
          ['finished', finished],
        ]) {
          ids[key] = (
            await json(context, 'post', `/api/projects/${projectId}/tasks`, {
              title,
              description: 'Keep it small.',
              priority: 'P2',
              repo_ids: repoId ? [repoId] : [],
              label_ids: [],
            })
          ).id;
        }

        const db = new DatabaseSync(path.join(dataDir, 'friday.db'));
        try {
          const common = { db, dataDir, projectId: Number(projectId), repoId };
          seedRun({
            ...common,
            taskId: ids.working,
            status: 'waiting',
            stageIndex: 1,
            statuses: { plan: 'done', implement: 'stopped', verify: 'pending' },
          });
          seedRun({
            ...common,
            taskId: ids.finished,
            status: 'done',
            stageIndex: 2,
            statuses: { plan: 'done', implement: 'done', verify: 'done' },
          });
          db.prepare(`UPDATE tasks SET status = 'done' WHERE id = ?`).run(ids.finished);
        } finally {
          db.close();
        }
      });

      const dialog = () => page.getByRole('dialog');
      const stages = () => dialog().getByRole('tablist', { name: 'Stages' });

      await step('The task dialog opens larger than 1160 x 90vh, with no sideways scroll', async () => {
        await page.goto(`/projects/${ids.project}/board?task=${ids.working}`);
        await stages().waitFor();
        const box = await dialog().boundingBox();
        const viewport = page.viewportSize();
        if (!box || box.width <= 1160) {
          throw new Error(`expected the dialog wider than 1160px, got ${box?.width} in a ${viewport.width}px window`);
        }
        if (box.height <= viewport.height * 0.9) {
          throw new Error(`expected the dialog taller than 90vh (${viewport.height * 0.9}px), got ${box.height}`);
        }
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        if (overflow > 0) throw new Error(`the page scrolls sideways by ${overflow}px`);
        await settled(page);
      });

      await step(
        'The stages read as connected steps, with the stopped stage open and its controls on the same row',
        async () => {
          const implement = stages().getByRole('tab', { name: /Implement/ });
          if ((await implement.getAttribute('aria-selected')) !== 'true') {
            throw new Error('expected the stopped Implement stage to be the open tab');
          }
          const row = stages().locator('..');
          await row.getByRole('button', { name: /Resume/ }).waitFor();
          await row.getByRole('button', { name: /Rerun/ }).waitFor();
          const strip = await stages().boundingBox();
          const resume = await row.getByRole('button', { name: /Resume/ }).boundingBox();
          if (Math.abs(strip.y + strip.height / 2 - (resume.y + resume.height / 2)) > 4) {
            throw new Error('expected the stage controls on the same row as the stage tabs');
          }
          await settled(page);
        },
      );

      await step('Status lines sit on the left edge of the conversation, not centred', async () => {
        await stages().getByRole('tab', { name: /Plan/ }).click();
        const line = dialog().getByText('Round 1 passed', { exact: true });
        await line.scrollIntoViewIfNeeded();
        const said = await dialog().getByText('Here is the plan for the settings page.').boundingBox();
        const marker = await line.boundingBox();
        if (marker.x - said.x > 40) {
          throw new Error(
            `expected the status line to start at the conversation's left edge, it is ${marker.x - said.x}px in`,
          );
        }
        await settled(page);
      });

      await step('An opened tool call closes again from the group header', async () => {
        const header = dialog().getByRole('button', { name: /3 tool calls/ });
        await header.scrollIntoViewIfNeeded();
        await dialog().getByRole('button', { name: /^Bash/ }).click();
        await dialog().getByText('14 passed, 0 failed').waitFor();
        if ((await header.getAttribute('aria-expanded')) !== 'true') {
          throw new Error('expected the header to report the group as open once a call is open');
        }
        await settled(page);
        await header.click();
        await dialog().getByText('14 passed, 0 failed').waitFor({ state: 'hidden' });
        if ((await header.getAttribute('aria-expanded')) !== 'false') {
          throw new Error('expected the header to close the group');
        }
        await settled(page);
      });

      await step('The Verify stage box attaches a file', async () => {
        await stages()
          .getByRole('tab', { name: /Verify/ })
          .click();
        const box = dialog().locator('[data-task-box]');
        await box.getByRole('button', { name: /Attach/ }).waitFor();
        await box.getByText('Held until Verify starts').waitFor();
        await box.locator('input[type=file]').setInputFiles({
          name: 'screenshot.png',
          mimeType: 'image/png',
          buffer: PNG,
        });
        await box.getByAltText('screenshot.png').waitFor();
        await settled(page);
      });

      await step('Sending puts the file beside the words in the chat, and the box lets go of it', async () => {
        const box = dialog().locator('[data-task-box]');
        await box.getByRole('textbox', { name: 'Talk to this stage' }).fill('Check it against this screenshot');
        await box.getByRole('button', { name: 'Send to Verify' }).click();
        await dialog().getByText('Check it against this screenshot').waitFor();
        await dialog().getByText('Delivered when this stage starts').waitFor();
        // In the chat column: the box's own thumbnail is a link to the same file
        // until the box has let go of it.
        const link = dialog()
          .locator('[data-assistant-scroll]')
          .getByRole('link', { name: /screenshot\.png/ });
        await link.waitFor();
        if (!/^\/api\/attachments\/\d+$/.test((await link.getAttribute('href')) ?? '')) {
          throw new Error(`expected the chip to link to the uploaded file, got ${await link.getAttribute('href')}`);
        }
        await box.getByAltText('screenshot.png').waitFor({ state: 'hidden' });
        await settled(page);
      });

      await step('The server holds the message with the file and marks the file sent', async () => {
        const events = await json(context, 'get', `/api/runs/${await runIdOf(context, ids.working)}/events`);
        const list = Array.isArray(events) ? events : (events.events ?? []);
        const held = list.find(e => e.type === 'stage_held' && e.text === 'Check it against this screenshot');
        if (!held?.attachments?.some(a => a.filename === 'screenshot.png')) {
          throw new Error(`expected the held message to carry screenshot.png, got ${JSON.stringify(held)}`);
        }
        const pending = await json(
          context,
          'get',
          `/api/attachments?owner_kind=task&owner_id=${ids.working}&kind=input&pending=1`,
        );
        if (pending.attachments.length !== 0) {
          throw new Error(`expected no file still waiting in the box, got ${JSON.stringify(pending.attachments)}`);
        }
        await settled(page);
      });

      await step('A done task shows its chat with no message box', async () => {
        await page.goto(`/projects/${ids.project}/board?task=${ids.finished}`);
        await stages().waitFor();
        await dialog().getByText('Round 1 passed', { exact: true }).first().waitFor();
        if (await dialog().getByRole('textbox', { name: 'Talk to this stage' }).count()) {
          throw new Error('expected no message box on a done task');
        }
        if (await dialog().locator('[data-task-box]').count()) {
          throw new Error('expected no box area at all on a done task');
        }
        // Opened by a link, the dialog is focused itself: no focus ring round it.
        const outline = await dialog().evaluate(el => getComputedStyle(el).outlineStyle);
        if (outline !== 'none') throw new Error(`expected no outline round the dialog, got ${outline}`);
        await settled(page);
      });
    },
  );

// A 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const STAGES = [
  ['plan', 'Plan'],
  ['implement', 'Implement'],
  ['verify', 'Verify'],
];

// One Feature run as the runner records it: the runs row with its stages, and
// run-<id>.jsonl with each stage's slice of the stream.
function seedRun(opts) {
  const { db, dataDir, projectId, repoId, taskId, status, stageIndex, statuses } = opts;
  const at = minute => `2026-09-17T09:${String(minute).padStart(2, '0')}:00.000Z`;
  const stages = STAGES.map(([id, title], i) => ({
    id,
    title,
    status: statuses[id],
    summary: statuses[id] === 'done' ? `${title} finished.` : '',
    session_id: null,
    attempts: 0,
    model: 'sonnet',
    started_at: statuses[id] === 'pending' ? null : at(i * 10),
    finished_at: statuses[id] === 'done' ? at(i * 10 + 8) : null,
  }));
  const definition = {
    name: 'Feature',
    description: '',
    stages: [],
    finalize: { commit: false, pr: 'skip' },
    reflection: false,
  };
  const result = db
    .prepare(
      `INSERT INTO runs (task_id, project_id, repo_id, workflow_id, workflow_name, workflow_def, status,
                         stage_index, stages, branch, worktree, base_branch, started_at, finished_at, scope)
       VALUES (?, ?, ?, NULL, 'Feature', ?, ?, ?, ?, ?, '', 'main', ?, ?, 'repo')`,
    )
    .run(
      taskId,
      projectId,
      repoId,
      JSON.stringify(definition),
      status,
      stageIndex,
      JSON.stringify(stages),
      `friday/${taskId}`,
      at(0),
      status === 'done' ? at(28) : null,
    );
  const runId = Number(result.lastInsertRowid);

  const events = [];
  const push = (minute, e) => events.push({ ts: at(minute), ...e });
  // Plan: the agent's words, a stretch of tool calls, a check round that fails
  // then passes, and the stage done.
  push(0, { type: 'stage_start', stage: 'plan', title: 'Plan' });
  push(1, {
    type: 'text',
    stage: 'plan',
    turn: `p1-${runId}`,
    text: 'Here is the plan for the settings page.\n\n- Group the toggles by area\n- Move `Danger zone` to the bottom',
  });
  push(2, {
    type: 'tool',
    stage: 'plan',
    tool_use_id: `r1-${runId}`,
    name: 'Read',
    detail: 'packages/web/src/pages/Settings.tsx',
  });
  push(2, {
    type: 'tool_result',
    stage: 'plan',
    tool_use_id: `r1-${runId}`,
    ok: true,
    text: 'export function Settings() {\n  ...\n}',
  });
  push(3, { type: 'tool', stage: 'plan', tool_use_id: `g1-${runId}`, name: 'Grep', detail: 'Danger zone' });
  push(3, { type: 'tool_result', stage: 'plan', tool_use_id: `g1-${runId}`, ok: true, text: 'Settings.tsx:212' });
  push(4, { type: 'tool', stage: 'plan', tool_use_id: `b1-${runId}`, name: 'Bash', detail: 'npm test -- Settings' });
  push(4, { type: 'tool_result', stage: 'plan', tool_use_id: `b1-${runId}`, ok: true, text: '14 passed, 0 failed' });
  push(5, {
    type: 'text',
    stage: 'plan',
    turn: `p2-${runId}`,
    text: 'The plan is written. The page keeps its routes; only the layout moves.',
  });
  push(6, { type: 'check_start', stage: 'plan', round: 1, kind: 'judge' });
  push(7, { type: 'check_result', stage: 'plan', round: 1, verdict: 'pass' });
  push(8, { type: 'stage_done', stage: 'plan' });
  // Implement: started, some work, then stopped (or finished, on the done run).
  push(10, { type: 'stage_start', stage: 'implement', title: 'Implement' });
  push(11, {
    type: 'text',
    stage: 'implement',
    turn: `i1-${runId}`,
    text: 'Moving the toggles into three groups now.',
  });
  push(12, {
    type: 'tool',
    stage: 'implement',
    tool_use_id: `e1-${runId}`,
    name: 'Edit',
    detail: 'packages/web/src/pages/Settings.tsx',
  });
  push(12, { type: 'tool_result', stage: 'implement', tool_use_id: `e1-${runId}`, ok: true, text: 'wrote 40 lines' });
  if (statuses.implement === 'stopped') {
    push(13, { type: 'stage_stopped', stage: 'implement', by: null });
  } else {
    push(18, { type: 'stage_done', stage: 'implement' });
    push(20, { type: 'stage_start', stage: 'verify', title: 'Verify' });
    push(21, {
      type: 'text',
      stage: 'verify',
      turn: `v1-${runId}`,
      text: 'Checked the page in the browser; the groups render.',
    });
    push(22, { type: 'check_start', stage: 'verify', round: 1, kind: 'judge' });
    push(23, { type: 'check_result', stage: 'verify', round: 1, verdict: 'pass' });
    push(28, { type: 'stage_done', stage: 'verify' });
  }
  fs.mkdirSync(path.join(dataDir, 'runs'), { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'runs', `run-${runId}.jsonl`),
    events.map(e => JSON.stringify(e)).join('\n') + '\n',
  );
  return runId;
}

async function runIdOf(context, taskId) {
  const detail = await json(context, 'get', `/api/tasks/${taskId}`);
  return detail.runs[0].id;
}

async function json(context, method, url, data) {
  const res = await context.request[method](url, data ? { data } : undefined);
  if (!res.ok()) throw new Error(`${method.toUpperCase()} ${url} failed: ${res.status()} ${await res.text()}`);
  return res.json();
}

// The still for a step is taken the moment its body returns; let a click's
// transition finish first.
async function settled(page) {
  await page.waitForTimeout(600);
}
