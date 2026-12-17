export default async ({ flow }) =>
  flow('Adding a note to a fresh task from its composer box', async ({ page, step }) => {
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

    const taskTitle = `Refine flow check ${Date.now()}`;

    await step('Create a task manually with a starting spec', async () => {
      await page.getByRole('button', { name: 'New task' }).click();
      await page.getByRole('button', { name: 'Write it myself' }).click();
      await page.getByLabel('Title').fill(taskTitle);
      await page
        .getByLabel('Description')
        .fill(
          '## Context\n\nThe login page should show a spinner while it checks the session.\n\n## Acceptance criteria\n- Spinner shows during the check',
        );
      const createButton = page.getByRole('button', { name: 'Save for later' });
      await createButton.scrollIntoViewIfNeeded();
      await createButton.click();
      // Save for later leaves the task in Backlog rather than opening it, so open
      // it from its row to reach the same composer this flow needs.
      await page.getByText(taskTitle, { exact: true }).first().click();
      await page.getByRole('heading', { name: taskTitle }).first().waitFor();
    });

    await step('The task page has one box, inviting what else the task should cover', async () => {
      await page.getByLabel('Talk to this task').waitFor();
      await page.getByRole('button', { name: 'Add to the task' }).waitFor();
    });

    await step('Shift+Enter writes a newline instead of sending', async () => {
      const box = page.getByLabel('Talk to this task');
      await box.fill('First line');
      await box.press('Shift+Enter');
      await box.pressSequentially('second line');
      await require_value_kept(box);
    });

    await step('Enter sends the note; it becomes part of the task', async () => {
      const box = page.getByLabel('Talk to this task');
      await box.fill('Also add a Cancel button next to the spinner so people are not stuck waiting.');
      await box.press('Enter');
      await require_value_cleared(box);
      await page.getByText('Added to the task').waitFor();
      await page.getByText('Also add a Cancel button next to the spinner so people are not stuck waiting.').waitFor();
    });
  });

async function require_value_kept(box) {
  const value = await box.inputValue();
  if (!value.includes('First line') || !value.includes('second line')) {
    throw new Error(`expected Shift+Enter to insert a newline rather than send, textarea held: ${value}`);
  }
}

async function require_value_cleared(box) {
  for (let i = 0; i < 50; i++) {
    if ((await box.inputValue()) === '') return;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('expected the textarea to clear after sending');
}
