export default async ({ flow }) =>
  flow('Verification settings cover web, mobile and desktop products', async ({ page, step }) => {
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

    await step('The tab describes a product that can be a web, mobile or desktop app', async () => {
      await page.getByText(/a desktop app with a debugging port/).waitFor();
    });

    await step('Desktop app is one of the kinds on offer, beside web, Android and something else', async () => {
      await page.getByRole('combobox', { name: 'Product under test' }).click();
      await page.getByRole('option', { name: /web app/ }).waitFor();
      await page.getByRole('option', { name: /Android app/ }).waitFor();
      await page.getByRole('option', { name: /desktop app/ }).waitFor();
      await page.getByRole('option', { name: /something else - nothing is started/ }).waitFor();
      // The popup fades in; let it finish so the still shows the options at
      // full strength rather than halfway through their animation.
      await page.waitForTimeout(300);
    });

    await step('Choosing desktop app asks for the start command that hands over the debugging port', async () => {
      await page.getByRole('option', { name: /desktop app/ }).click();
      await page.getByText(/It has to hand the app \{cdpPort\}/).waitFor();
      await page.getByPlaceholder('npm run desktop -- --remote-debugging-port={cdpPort}').waitFor();
    });

    await step('A start command with no port to attach to cannot be saved', async () => {
      await page.getByRole('textbox', { name: 'Start command' }).fill('npm run desktop');
      const save = page.getByRole('button', { name: 'Save verification settings' });
      // The form is taller than the window once the desktop fields are out, so
      // bring the button into the still: the reviewer is being shown it refuse.
      await save.scrollIntoViewIfNeeded();
      await page.getByRole('button', { name: 'Save verification settings', disabled: true }).waitFor();
    });

    await step('Handing over {cdpPort} makes the recipe saveable', async () => {
      await page
        .getByRole('textbox', { name: 'Start command' })
        .fill('npm run desktop -- --remote-debugging-port={cdpPort}');
      const save = page.getByRole('button', { name: 'Save verification settings' });
      await save.scrollIntoViewIfNeeded();
      await page.getByRole('button', { name: 'Save verification settings', disabled: false }).waitFor();
    });

    await step('The Build rung on the Runs tab no longer promises a browser', async () => {
      await page.getByRole('link', { name: 'Runs' }).click();
      await page.getByText('Implementing, fixing, verifying the change.').waitFor();
      // The rail marks the tab it is on with aria-current and fades the colour
      // in; wait for both so the still shows one selected tab, not two lit ones.
      await page.locator('nav a[aria-current="page"]:has-text("Runs")').waitFor();
      await page.waitForTimeout(300);
    });
  });
