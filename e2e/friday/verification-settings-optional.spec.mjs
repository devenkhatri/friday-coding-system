export default async ({ flow }) =>
  flow('Verification settings describe themselves as optional, not required', async ({ page, step }) => {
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

    await step('Open Settings, then the Verification tab', async () => {
      // The sidebar's own "Settings" link (personal settings, /settings) shares
      // its accessible name with this project's Settings tab - scope to the
      // project one by its href, which nests under /projects/:id.
      await page.locator('a[href*="/projects/"][href$="/settings"]').click();
      await page.getByRole('link', { name: 'Verification' }).click();
      await page.getByRole('heading', { name: 'Verification' }).waitFor();
    });

    await step('The tab explains that filling it in is optional', async () => {
      await page.getByText(/will ask in the run and remember the answer/).waitFor();
    });

    await step('An unset recipe is described as Friday asking in the run, not a hard requirement', async () => {
      await page
        .getByRole('combobox', { name: 'Product under test' })
        .getByText(/asks in the run/)
        .waitFor();
    });

    await step('The dropdown itself spells out that behaviour on its "not set" option', async () => {
      await page.getByRole('combobox', { name: 'Product under test' }).click();
      await page.getByRole('option', { name: /Friday asks in the run how to start the product/ }).waitFor();
      await page.keyboard.press('Escape');
    });
  });
