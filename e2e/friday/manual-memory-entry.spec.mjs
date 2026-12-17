export default async ({ flow }) =>
  flow('Writing a manual entry to memory from the Memory page', async ({ page, step }) => {
    await page.goto('/');

    // A fresh database shows first-run setup; a database this flow already set up
    // on an earlier run shows the login screen instead - sign back into the same
    // account rather than failing, so the flow can run more than once in a row.
    await step('Create the owner account on first-run setup', async () => {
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
      const dashboardHeading = page.getByRole('heading', { name: /, Dana$/ });
      await goButton.or(dashboardHeading).waitFor();
      if (await goButton.isVisible()) await goButton.click();
    });

    await step('Land on the dashboard', async () => {
      await page.getByRole('heading', { name: /, Dana$/ }).waitFor();
    });

    await step('Open a project, creating the demo project if none exist yet', async () => {
      const projectCard = page.locator('a[href^="/projects/"][href$="/board"]').first();
      if (await projectCard.isVisible().catch(() => false)) {
        await projectCard.click();
      } else {
        await page.getByRole('button', { name: 'Create demo project' }).click();
      }
      await page.getByRole('link', { name: 'Memory' }).waitFor();
    });

    await step('Open the Memory tab', async () => {
      await page.getByRole('link', { name: 'Memory' }).click();
      await page.getByText('Write to memory').waitFor();
    });

    // A unique port number per run: the server under test stays up across runs, and
    // Friday rewrites the note before saving it, so a fixed note can collapse to the
    // same rewritten lesson line as a previous run and fail as a dupe. A number that
    // changes every run survives the rewrite (it has to keep the human's meaning) and
    // keeps this run's line distinct from any earlier one.
    const port = 20000 + (Date.now() % 10000);

    await step('Pick the System tier and type a note', async () => {
      await page.getByLabel('Tier to add this entry to').click();
      await page.getByRole('option', { name: 'System' }).click();
      await page
        .getByPlaceholder(/Tell Friday something to remember/)
        .fill(`always double check that port ${port} is free before starting a dev server on it`);
    });

    await step('Submit it and see it land in System memory', async () => {
      await page.getByRole('button', { name: 'Add to memory' }).click();
      // Writing an entry runs a real Claude turn to place and phrase it; give it
      // real time to come back rather than the default 30s.
      await page.getByText('Added to System memory').waitFor({ timeout: 120_000 });
    });

    await step('The System tier now has a lessons file containing the note', async () => {
      await page.getByRole('tab', { name: 'System' }).click();
      await page.getByRole('button', { name: 'lessons.md', exact: true }).waitFor();
      // Friday rewrites the raw note into a terse lesson line before saving it, so
      // check for the port number it must keep rather than the exact words typed.
      await page.getByText(new RegExp(String(port))).waitFor();
    });
  });
