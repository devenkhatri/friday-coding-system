export default async ({ flow }) =>
  flow('Profile button opens a dropdown', async ({ page, step }) => {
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

    // Scoped to the dropdown itself: a machine with more than one connected GitHub
    // account shows its own per-account "Sign out" button on the Health tab, so a
    // page-wide role query for "Sign out" is ambiguous once one is connected.
    const menu = page.getByRole('menu');

    await step('Click the profile button', async () => {
      await page.getByRole('button', { name: 'Dana Lee' }).click();
      await menu.getByRole('button', { name: 'Sign out' }).waitFor();
    });

    await step("The menu shows the signed-in user's name and email", async () => {
      await page.getByText('dana@example.com · owner').waitFor();
    });

    await step('The menu shows a Settings link', async () => {
      await menu.getByRole('button', { name: 'Settings', exact: true }).waitFor();
    });

    await step('Escape closes the menu', async () => {
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
    });

    await step('Clicking outside the menu closes it', async () => {
      await page.getByRole('button', { name: 'Dana Lee' }).click();
      await menu.waitFor();
      // The dashboard heading is plain text, never a link, so this is always safe
      // background regardless of what else the dashboard is showing.
      await page.getByRole('heading', { name: /, Dana$/ }).click();
      await menu.waitFor({ state: 'hidden' });
    });

    await step('Settings navigates there and closes the menu', async () => {
      // The Settings page's own Integrations tab has per-account "Sign out"
      // buttons for connected GitHub accounts, so once there the role/name alone
      // is no longer unique on the page - scope to the profile menu itself,
      // found from the text only it carries.
      const menu = page.getByText('dana@example.com · owner').locator('../..');
      await page.getByRole('button', { name: 'Dana Lee' }).click();
      await menu.getByRole('button', { name: 'Settings', exact: true }).click();
      await page.getByRole('heading', { name: 'Settings' }).waitFor();
      await menu.waitFor({ state: 'hidden' });
    });
  });
