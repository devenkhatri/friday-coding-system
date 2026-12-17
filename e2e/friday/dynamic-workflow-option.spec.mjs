export default async ({ flow }) =>
  flow(
    'Picking Dynamic (no workflow) on a task, from creation and from the Properties rail',
    async ({ page, step }) => {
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

      const taskTitle = `Dynamic workflow check ${Date.now()}`;

      await step('Create a task and pick Dynamic (no workflow) instead of a real workflow', async () => {
        await page.getByRole('button', { name: 'New task' }).click();
        await page.getByRole('button', { name: 'Write it myself' }).click();
        await page.getByLabel('Title').fill(taskTitle);

        const workflowField = page.getByRole('combobox', { name: 'Workflow' });
        await workflowField.waitFor();
        await workflowField.click();
        await page.getByRole('option', { name: 'Dynamic (no workflow)' }).click();
        await require_text(workflowField, 'Dynamic (no workflow)');

        const createButton = page.getByRole('button', { name: 'Save for later' });
        await createButton.scrollIntoViewIfNeeded();
        await createButton.click();
        // Save for later leaves the task in Backlog rather than opening it.
        await page.getByText(taskTitle, { exact: true }).first().click();
        await page.getByRole('heading', { name: taskTitle }).first().waitFor();
      });

      await step('The Properties rail still shows Dynamic after the create round-trip and a reload', async () => {
        // A fresh GET of the task from the server, not just client-side state, is
        // the real proof that workflow_id was saved as null rather than quietly
        // swapped for the project's default workflow.
        await page.reload();
        await page.getByRole('heading', { name: taskTitle }).first().waitFor();
        const railWorkflow = page.getByRole('combobox', { name: 'Workflow' });
        await require_text(railWorkflow, 'Dynamic (no workflow)');
      });

      await step('Switching the rail to a real workflow, then back to Dynamic, keeps working both ways', async () => {
        const railWorkflow = page.getByRole('combobox', { name: 'Workflow' });
        await railWorkflow.click();
        const firstRealWorkflow = page.getByRole('option').filter({ hasNotText: 'Dynamic' }).first();
        const chosenName = await firstRealWorkflow.textContent();
        await firstRealWorkflow.click();
        await require_text(railWorkflow, chosenName.trim());

        await page.reload();
        await page.getByRole('heading', { name: taskTitle }).first().waitFor();
        await require_text(page.getByRole('combobox', { name: 'Workflow' }), chosenName.trim());

        await page.getByRole('combobox', { name: 'Workflow' }).click();
        await page.getByRole('option', { name: 'Dynamic (no workflow)' }).click();
        await require_text(page.getByRole('combobox', { name: 'Workflow' }), 'Dynamic (no workflow)');
      });
    },
  );

async function require_text(locator, text) {
  for (let i = 0; i < 25; i++) {
    if ((await locator.textContent())?.includes(text)) return;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`expected element to contain "${text}", found "${await locator.textContent()}"`);
}
