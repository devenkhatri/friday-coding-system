export default async ({ flow }) =>
  flow('A done task offers Generate evidence, and says why when it cannot', async ({ page, step, context }) => {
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

    await step('Skip the machine setup screen if it appears', async () => {
      const goButton = page.getByRole('button', { name: 'Go to Friday' });
      const demoButton = page.getByRole('button', { name: 'Create demo project' });
      const projectLink = page.locator('a[href^="/projects/"][href$="/board"]').first();
      await goButton.or(demoButton).or(projectLink).waitFor();
      if (await goButton.isVisible()) await goButton.click();
    });

    await step('Open a project, creating the demo project if none exists yet', async () => {
      const demoButton = page.getByRole('button', { name: 'Create demo project' });
      const projectLink = page.locator('a[href^="/projects/"][href$="/board"]').first();
      await demoButton.or(projectLink).waitFor();
      if (await demoButton.isVisible()) await demoButton.click();
      else await projectLink.click();
      await page.getByRole('button', { name: 'New task' }).waitFor();
    });

    const taskTitle = `Evidence action check ${Date.now()}`;

    await step('Create a task and open it', async () => {
      await page.getByRole('button', { name: 'New task' }).click();
      await page.getByRole('button', { name: 'Write it myself' }).click();
      await page.getByLabel('Title').fill(taskTitle);
      await page.getByLabel('Description').fill('## Context\n\nSomething a reviewer would want proof of.');
      const createButton = page.getByRole('button', { name: 'Save for later' });
      await createButton.scrollIntoViewIfNeeded();
      await createButton.click();
      // Save for later leaves the task in Backlog rather than opening it, so open
      // it from its row.
      await page.getByText(taskTitle, { exact: true }).first().click();
      await page.getByRole('heading', { name: taskTitle }).first().waitFor();
    });

    // The menu is left open on purpose: the still for this step is what shows a
    // reviewer the item is not there. The next step reloads the page, which
    // closes it.
    await step('An unfinished task has no Generate evidence in its actions menu', async () => {
      await page.getByRole('button', { name: 'Task actions' }).click();
      // Export is a plain button the menu re-styles, not a menuitem, so the
      // menu container is what says the list has rendered.
      await page.getByRole('menu').getByRole('button', { name: 'Export' }).waitFor();
      await require_absent(page.getByRole('menuitem', { name: 'Generate evidence' }));
      await settled(page);
    });

    // Reaching 'done' through the product means a full agent run and an
    // approval, which this flow cannot afford - so the two preconditions this
    // action needs are set the way the server would have set them, and
    // everything the flow actually judges happens in the browser afterwards.
    // The recipe is one of them: without it the button refuses for that reason
    // instead of the one this flow is about.
    await step('Give the project a start recipe, and put the task into Done', async () => {
      const url = new URL(page.url());
      const taskId = url.searchParams.get('task');
      const projectId = /\/projects\/(\d+)\//.exec(url.pathname)?.[1];
      if (!taskId || !projectId) throw new Error(`expected the URL to name the project and task, got ${page.url()}`);
      const recipe = await context.request.patch(`/api/projects/${projectId}`, {
        data: { verification: { kind: 'web', start: 'npm start' } },
      });
      if (!recipe.ok()) throw new Error(`could not set the recipe: ${recipe.status()} ${await recipe.text()}`);
      const res = await context.request.patch(`/api/tasks/${taskId}`, { data: { status: 'done' } });
      if (!res.ok()) throw new Error(`could not put the task into Done: ${res.status()} ${await res.text()}`);
      await page.reload();
      await page.getByText(/^Done/).first().waitFor();
    });

    await step('The done task offers Generate evidence in its actions menu', async () => {
      await page.getByRole('button', { name: 'Task actions' }).click();
      await page.getByRole('menuitem', { name: 'Generate evidence' }).waitFor();
      await settled(page);
    });

    await step('Pressing it says why this task has nothing to record, rather than doing nothing', async () => {
      await page.getByRole('menuitem', { name: 'Generate evidence' }).click();
      // This task has never run, so there is no branch to record against, and
      // the person is told exactly that - the failure reaches them instead of
      // the press appearing to do nothing at all.
      await page.getByText(/nothing to record evidence against/).waitFor();
      await settled(page);
    });
  });

// The still for a step is taken the moment its body returns, so a menu still
// fading in or a toast still sliding up is what a reviewer would be left
// looking at. Both animations are well under this.
async function settled(page) {
  await page.waitForTimeout(600);
}

async function require_absent(locator) {
  // The menu is already open and rendered, so a missing item is missing now -
  // no wait, or a menu that renders slowly would read as a pass.
  if (await locator.count()) throw new Error('expected no "Generate evidence" item on a task that is not done');
}
