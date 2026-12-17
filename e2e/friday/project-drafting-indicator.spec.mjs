export default async ({ flow }) =>
  flow('Sidebar shows a drafting indicator while AI writes a ticket', async ({ page, step }) => {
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

    await step('The sidebar row for this project starts with no drafting dot', async () => {
      await page.locator('[title="drafting a ticket"]').waitFor({ state: 'detached' });
    });

    await step('Start Generate with AI on a new task', async () => {
      await page.getByRole('button', { name: 'New task' }).click();
      await page
        .getByLabel('What do you want done?')
        .fill('Add a small "Copied!" toast when someone clicks the copy-link button on a task.');
      await page.getByRole('button', { name: 'Generate with AI' }).click();
      await page.getByText('Friday is writing your ticket').waitFor();
    });

    await step('The sidebar row picks up a drafting indicator while the agent writes', async () => {
      await page.locator('[title="drafting a ticket"]').first().waitFor();
    });

    await step('Close the dialog; the board keeps drafting and the sidebar keeps the indicator', async () => {
      // The dialog has two things named "Close": the header's icon-only X and the
      // footer's text button; the footer one is last in the DOM.
      await page
        .getByRole('dialog')
        .filter({ hasText: 'New task' })
        .getByRole('button', { name: 'Close' })
        .last()
        .click();
      await page.getByText('written by AI, yours to confirm').waitFor();
      await page.locator('[title="drafting a ticket"]').first().waitFor();
    });

    await step('The indicator clears once the draft finishes', async () => {
      // The draft runs a real Claude turn; give it real time to come back, either
      // to ready (a ticket appears under Drafting -> review) or to error.
      await page.locator('[title="drafting a ticket"]').waitFor({ state: 'detached', timeout: 120_000 });
    });

    await step('Discard the finished draft so it does not linger for the next run', async () => {
      // Drafts this flow leaves behind would otherwise pile up in the shared demo
      // project and confuse unrelated flows (a resolved draft still shows up as
      // "ready for you" and can auto-open its review the next time a page mounts
      // the board), so clean up everything it created before finishing.
      const discard = page.getByTitle('Discard this draft');
      while (
        await discard
          .first()
          .isVisible()
          .catch(() => false)
      ) {
        await discard.first().click();
        await page.waitForTimeout(200);
      }
    });
  });
