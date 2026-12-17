import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export default async ({ flow }) =>
  flow('A run and a workflow can be seen as a node map', async ({ page, step, context }) => {
    await page.goto('/');

    // A fresh database shows first-run setup; a database this flow already set up
    // on an earlier run shows the login screen instead - sign back into the same
    // account rather than failing, so the flow can run more than once in a row.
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
    const title = `Add a CSV export to the report ${stamp}`;
    const ids = {};

    // A finished run only ever comes from the runner, which this flow cannot
    // afford to drive end to end, and no route writes one. So the task is
    // filed over the API and given the run a Feature workflow would have left
    // behind, written the way the server writes it (status 'done', never
    // 'running', so no agent is started for it). The database is the one the
    // product under test uses, found through its own API: a project's `path`
    // is <data dir>/projects/<name>, and friday.db sits in the data dir.
    await step('File a task and give it a finished run with a checked stage', async () => {
      const projectId = /\/projects\/(\d+)\//.exec(new URL(page.url()).pathname)?.[1];
      if (!projectId) throw new Error(`expected the URL to name the project, got ${page.url()}`);
      ids.project = projectId;
      const detail = await json(context, 'get', `/api/projects/${projectId}`);
      const repoId = detail.repos[0]?.id ?? null;
      ids.workflow = detail.workflows.find(w => w.name === 'Feature')?.id ?? detail.workflows[0]?.id;
      if (!ids.workflow) throw new Error('expected the project to have a workflow');

      ids.task = (
        await json(context, 'post', `/api/projects/${projectId}/tasks`, {
          title,
          description: 'Add a Download CSV button to the report page.',
          priority: 'P2',
          repo_ids: repoId ? [repoId] : [],
          label_ids: [],
        })
      ).id;

      const db = new DatabaseSync(path.resolve(detail.project.path, '..', '..', 'friday.db'));
      try {
        seedFeatureRun(db, { projectId: Number(projectId), repoId, taskId: ids.task });
      } finally {
        db.close();
      }
      const res = await context.request.patch(`/api/tasks/${ids.task}`, { data: { status: 'review' } });
      if (!res.ok()) throw new Error(`could not put the task into review: ${res.status()} ${await res.text()}`);
    });

    const runMap = () => page.getByRole('group', { name: /^Map of run/ });
    const node = name => runMap().getByRole('button', { name });

    await step('The task page has a Map tab beside Runs', async () => {
      await page.goto(`/projects/${ids.project}/board?task=${ids.task}`);
      await page.getByRole('heading', { name: title }).first().waitFor();
      const tabs = page.getByRole('tablist', { name: 'Task' });
      await tabs.getByRole('tab', { name: /^Runs/ }).waitFor();
      await tabs.getByRole('tab', { name: 'Map' }).click();
      await runMap().waitFor();
      await settled(page);
    });

    await step(
      'The map draws the run, its stages in order and the check rounds, with status and duration',
      async () => {
        await runMap().getByText('Run 1 · Feature').waitFor();
        for (const name of [/Plan/, /Implement/, /Test/, /Round 1 · judge/, /Round 2 · judge/]) {
          await node(name).waitFor();
        }
        await runMap().getByText('done · 9m · opus').waitFor();
        await runMap()
          .getByText(/fail · 2m · The export has no header row/)
          .waitFor();
        // Lines join the cards: one per parent-child pair (3 stages + 3 rounds).
        const lines = await runMap().locator('svg path').count();
        if (lines !== 6) throw new Error(`expected 6 connecting lines, found ${lines}`);
        // It opens on the stage the run got to, with its record underneath.
        if ((await node(/Test/).getAttribute('aria-pressed')) !== 'true') {
          throw new Error('expected the map to open on the last stage the run reached');
        }
        await page.getByText('Ran the test suite.').waitFor();
        await settled(page);
      },
    );

    await step('Clicking a check round opens the stage it checked, with every round and its findings', async () => {
      await node(/Round 1 · judge/).click();
      await page.getByText('Added the Download CSV button.').waitFor();
      await page.getByText('2 attempts').waitFor();
      // The judge's finding lives only in the stage's record, not on the map.
      await page.getByText('src/csv.ts:12').waitFor();
      await settled(page);
    });

    await step('Clicking a stage opens that stage instead', async () => {
      await node(/Plan/).click();
      await page.getByText('Planned the export button and the CSV writer.').waitFor();
      if (await page.getByText('Added the Download CSV button.').count()) {
        throw new Error('expected the Implement stage detail to be replaced by Plan');
      }
      await settled(page);
    });

    await step('The Runs tab still lists every stage as before', async () => {
      await page.getByRole('tablist', { name: 'Task' }).getByRole('tab', { name: /^Runs/ }).click();
      await page.getByText('Planned the export button and the CSV writer.').waitFor();
      await page.getByText('Added the Download CSV button.').waitFor();
      await page.getByText('Ran the test suite.').waitFor();
      await settled(page);
    });

    const workflowMap = () => page.getByRole('group', { name: 'Workflow map' });

    await step('The workflow editor offers a List / Map switch over its stages', async () => {
      await page.goto(`/projects/${ids.project}/workflows/${ids.workflow}`);
      await page.getByRole('group', { name: 'Stage view' }).waitFor();
      await page.getByLabel(/^Reorder stage 1:/).waitFor();
      await settled(page);
    });

    await step('Map draws the workflow, its stages, their checks and how the run ends', async () => {
      await page.getByRole('button', { name: 'Map', exact: true }).click();
      await workflowMap().waitFor();
      await workflowMap()
        .getByRole('button', { name: /When the run ends/ })
        .waitFor();
      const cards = await workflowMap().getByRole('button').count();
      if (cards < 3) throw new Error(`expected the workflow's stages on the map, found ${cards} cards`);
      if (await page.getByLabel(/^Reorder stage /).count()) {
        throw new Error('expected the map to take the place of the rail list');
      }
      await settled(page);
    });

    await step("Clicking a stage on the map opens it in the editor's form", async () => {
      const second = workflowMap().locator('[data-node="stage:1"]');
      const secondTitle = (await second.locator('span[title]').first().getAttribute('title')) ?? '';
      await second.click();
      const input = page.getByRole('textbox', { name: 'Stage title' });
      await input.waitFor();
      if ((await input.inputValue()) !== secondTitle) {
        throw new Error(`expected the form to show ${secondTitle}, got ${await input.inputValue()}`);
      }
      if ((await second.getAttribute('aria-pressed')) !== 'true') throw new Error('expected the clicked card selected');
      await settled(page);
    });

    await step('Switching back to List restores the reorderable stage list', async () => {
      await page.getByRole('button', { name: 'List', exact: true }).click();
      await page.getByLabel(/^Reorder stage 1:/).waitFor();
      if (await workflowMap().count()) throw new Error('expected the map to be gone in List view');
      await settled(page);
    });
  });

// One finished Feature run as the runner records one: Plan, an Implement that a
// judge sent back once before passing, and a Test with one command round.
function seedFeatureRun(db, { projectId, repoId, taskId }) {
  const at = m => new Date(Date.parse('2026-09-16T12:00:00.000Z') + m * 60000).toISOString();
  const round = (n, kind, verdict, from, to, summary, findings) => ({
    round: n,
    kind,
    verdict,
    summary,
    ...(findings ? { findings } : {}),
    started_at: at(from),
    finished_at: at(to),
  });
  const base = { session_id: null, attempts: 1 };
  const stages = [
    {
      ...base,
      id: 'plan',
      title: 'Plan',
      status: 'done',
      model: 'opus',
      summary: 'Planned the export button and the CSV writer.',
      started_at: at(0),
      finished_at: at(9),
    },
    {
      ...base,
      id: 'implement',
      title: 'Implement',
      status: 'done',
      model: 'sonnet',
      attempts: 2,
      summary: 'Added the Download CSV button.',
      rounds: [
        round(1, 'judge', 'fail', 20, 22, 'The export has no header row.', [
          { file: 'src/csv.ts', line: 12, issue: 'no header row', expected: 'a header row' },
        ]),
        round(2, 'judge', 'pass', 28, 31, 'Header row added.'),
      ],
      started_at: at(9),
      finished_at: at(31),
    },
    {
      ...base,
      id: 'test',
      title: 'Test',
      status: 'done',
      model: 'sonnet',
      summary: 'Ran the test suite.',
      rounds: [round(1, 'command', 'pass', 36, 38, 'npm test passed')],
      started_at: at(31),
      finished_at: at(38),
    },
  ];
  const definition = {
    name: 'Feature',
    description: '',
    stages: [],
    finalize: { commit: true, pr: 'skip' },
    reflection: false,
  };
  db.prepare(
    `INSERT INTO runs (task_id, project_id, repo_id, workflow_id, workflow_name, workflow_def, status,
                       stage_index, stages, branch, worktree, base_branch, started_at, finished_at, scope)
     VALUES (?, ?, ?, NULL, 'Feature', ?, 'done', 2, ?, ?, '', 'main', ?, ?, 'repo')`,
  ).run(
    taskId,
    projectId,
    repoId,
    JSON.stringify(definition),
    JSON.stringify(stages),
    `friday/${taskId}`,
    at(0),
    at(38),
  );
}

async function json(context, method, url, data) {
  const res = await context.request[method](url, data ? { data } : undefined);
  if (!res.ok()) throw new Error(`${method.toUpperCase()} ${url} failed: ${res.status()} ${await res.text()}`);
  return res.json();
}

// The still for a step is taken the moment its body returns, so let a tab
// switch or a selection settle first.
async function settled(page) {
  await page.waitForTimeout(600);
}
