import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export default async ({ flow }) =>
  flow('A finished investigation offers its recommendation as a task to create', async ({ page, step, context }) => {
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
      // A machine Friday has not run agents on yet shows a one-time setup check
      // before the workspace; skip past it if it appears.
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
    const answered = `Why is the board slow to open? ${stamp}`;
    const nothingToDo = `Is the export endpoint worth caching? ${stamp}`;
    const recommendation = {
      title: `Batch the board refetch into one query ${stamp}`,
      description:
        'Every card refetches on its own today, so opening a project fans out one request per card.\n' +
        'Fold them into a single query keyed by the project.',
    };

    await step('File the investigation as a ticket', async () => {
      await page.getByRole('button', { name: 'New task' }).click();
      await page.getByRole('button', { name: 'Write it myself' }).click();
      await page.getByRole('textbox', { name: 'Title' }).fill(answered);
      await page
        .getByRole('textbox', { name: 'Description' })
        .fill('## Context\n\nOpening a project takes seconds. Find out where the time goes.');
      const save = page.getByRole('button', { name: 'Save for later' });
      await save.scrollIntoViewIfNeeded();
      await save.click();
      await page.getByText(answered, { exact: true }).first().waitFor();
    });

    // Reaching this state through the product means a real agent run - an
    // Investigate workflow end to end, then an approval - which this flow
    // cannot afford, and there is no route that writes a run either: a run is
    // only ever created by the runner. So both investigations are given the
    // finished run their Report stage would have left behind, written the way
    // the server writes it, and everything this flow actually judges happens
    // in the browser afterwards.
    //
    // The database is the one the product under test is using, found through
    // its own API rather than guessed: a project's `path` is
    // <data dir>/projects/<name>, so its grandparent is the data directory and
    // friday.db sits in it. Nothing here is specific to one machine.
    const ids = {};
    await step('Give both investigations the finished run their report would have left', async () => {
      const projectId = /\/projects\/(\d+)\//.exec(new URL(page.url()).pathname)?.[1];
      if (!projectId) throw new Error(`expected the URL to name the project, got ${page.url()}`);
      ids.project = projectId;

      const detail = await json(context, 'get', `/api/projects/${projectId}`);
      const repoId = detail.repos[0]?.id ?? null;
      const dbFile = path.resolve(detail.project.path, '..', '..', 'friday.db');

      const board = await json(context, 'get', `/api/projects/${projectId}/board`);
      ids.answered = board.tasks.find(t => t.title === answered)?.id;
      if (!ids.answered) throw new Error(`the ticket just filed is not on the board: ${answered}`);

      // The second investigation only exists for the contrast at the end, so
      // it is filed over the API rather than through the dialog a third time.
      ids.nothingToDo = (
        await json(context, 'post', `/api/projects/${projectId}/tasks`, {
          title: nothingToDo,
          description: 'Measure it before changing anything.',
          priority: 'P2',
          repo_ids: repoId ? [repoId] : [],
          label_ids: [],
        })
      ).id;

      const db = new DatabaseSync(dbFile);
      try {
        // One report recommends a specific ticket; the other read the code and
        // concluded there is nothing worth doing, so its result proposes none.
        seedInvestigateRun(db, { projectId: Number(projectId), repoId, taskId: ids.answered, recommendation });
        seedInvestigateRun(db, { projectId: Number(projectId), repoId, taskId: ids.nothingToDo, recommendation: null });
      } finally {
        db.close();
      }

      for (const id of [ids.answered, ids.nothingToDo]) {
        const res = await context.request.patch(`/api/tasks/${id}`, { data: { status: 'review' } });
        if (!res.ok()) throw new Error(`could not put task ${id} into review: ${res.status()} ${await res.text()}`);
      }
    });

    await step('The finished report names what it recommends doing next', async () => {
      await page.goto(`/projects/${ids.project}/board?task=${ids.answered}`);
      await page.getByRole('heading', { name: answered }).first().waitFor();
      const block = page.getByText('What this recommends doing next');
      await block.scrollIntoViewIfNeeded();
      await block.waitFor();
      await page.getByText(recommendation.title).waitFor();
      await page.getByRole('button', { name: 'Create the follow-up task' }).waitFor();
      await settled(page);
    });

    // The New Task dialog opens on top of the task it was pressed from, so
    // every assertion below is scoped to the dialog in front rather than to
    // the page, which still holds the ticket underneath.
    const dialog = () => page.getByRole('dialog').last();

    await step('Pressing it opens the New Task dialog with the recommendation already written', async () => {
      await page.getByRole('button', { name: 'Create the follow-up task' }).click();
      const title = dialog().getByRole('textbox', { name: 'Title' });
      await title.waitFor();
      const written = await title.inputValue();
      if (written !== recommendation.title) {
        throw new Error(`expected the report's own title in the dialog, got: ${written}`);
      }
      const body = await dialog().getByRole('textbox', { name: 'Description' }).inputValue();
      if (!body.startsWith(recommendation.description)) {
        throw new Error(`expected the report's own description in the dialog, got: ${body}`);
      }
      // An independent ticket, not a subtask - so it says in its own words
      // which investigation it came out of.
      if (!/Follows up on #\d+:/.test(body)) {
        throw new Error(`expected a back-reference to the investigation, got: ${body}`);
      }
      await settled(page);
    });

    await step('The usual Save for later / Start working choice still applies', async () => {
      const save = dialog().getByRole('button', { name: /Save for later/ });
      await save.scrollIntoViewIfNeeded();
      await save.waitFor();
      await dialog()
        .getByRole('button', { name: /Start working/ })
        .waitFor();
      await settled(page);
    });

    const edited = `Batch the board refetch ${stamp}`;
    await step('The words are editable before anything is created', async () => {
      const title = dialog().getByRole('textbox', { name: 'Title' });
      await title.scrollIntoViewIfNeeded();
      await title.fill(edited);
      await settled(page);
    });

    await step('Save for later files it as a ticket of its own', async () => {
      const save = dialog().getByRole('button', { name: /Save for later/ });
      await save.scrollIntoViewIfNeeded();
      await save.click();
      await page.getByText('Saved to Backlog. Press play on it whenever you are ready.').waitFor();
      await settled(page);
    });

    await step('A finished investigation that recommended nothing offers no such action', async () => {
      await page.goto(`/projects/${ids.project}/board?task=${ids.nothingToDo}`);
      await page.getByRole('heading', { name: nothingToDo }).first().waitFor();
      // Its review card is on screen - the run finished just the same - so a
      // missing button is missing because the report proposed nothing, not
      // because the card never rendered.
      const approve = page.getByRole('button', { name: 'Approve', exact: true }).last();
      await approve.scrollIntoViewIfNeeded();
      await approve.waitFor();
      if (await page.getByRole('button', { name: 'Create the follow-up task' }).count()) {
        throw new Error('expected no follow-up action on an investigation whose report proposed nothing');
      }
      await settled(page);
    });
  });

// One finished Investigate run, exactly as the runner records one: two done
// stages, the second carrying whatever its FRIDAY_STAGE_RESULT proposed.
function seedInvestigateRun(db, { projectId, repoId, taskId, recommendation }) {
  const stages = [
    {
      id: 'investigate',
      title: 'Investigate',
      status: 'done',
      summary: 'Traced it: the board fans out one request per card.',
      session_id: null,
      attempts: 0,
      model: 'sonnet',
      started_at: '2026-09-16T12:00:00.000Z',
      finished_at: '2026-09-16T12:07:00.000Z',
    },
    {
      id: 'report',
      title: 'Report',
      status: 'done',
      summary: 'Wrote the note: the answer, the evidence, and what to do about it.',
      session_id: null,
      attempts: 0,
      model: 'sonnet',
      started_at: '2026-09-16T12:07:00.000Z',
      finished_at: '2026-09-16T12:10:00.000Z',
      proposed_task: recommendation,
    },
  ];
  const definition = {
    name: 'Investigate',
    description: '',
    stages: [],
    finalize: { commit: false, pr: 'skip' },
    reflection: false,
  };
  db.prepare(
    `INSERT INTO runs (task_id, project_id, repo_id, workflow_id, workflow_name, workflow_def, status,
                       stage_index, stages, branch, worktree, base_branch, started_at, finished_at, scope)
     VALUES (?, ?, ?, NULL, 'Investigate', ?, 'done', 1, ?, ?, '', 'main', ?, ?, 'repo')`,
  ).run(
    taskId,
    projectId,
    repoId,
    JSON.stringify(definition),
    JSON.stringify(stages),
    `friday/${taskId}`,
    '2026-09-16T12:00:00.000Z',
    '2026-09-16T12:10:00.000Z',
  );
}

async function json(context, method, url, data) {
  const res = await context.request[method](url, data ? { data } : undefined);
  if (!res.ok()) throw new Error(`${method.toUpperCase()} ${url} failed: ${res.status()} ${await res.text()}`);
  return res.json();
}

// The still for a step is taken the moment its body returns, so a dialog still
// fading in or a toast still sliding up is what a reviewer would be left
// looking at. Both animations are well under this.
async function settled(page) {
  await page.waitForTimeout(600);
}
