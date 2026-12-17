export default async ({ flow }) =>
  flow(
    'Start another clears the New Task dialog back to a blank Ask step without closing it',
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

      await step('Write a ticket by hand, skipping the AI draft entirely', async () => {
        await page.getByRole('button', { name: 'New task' }).click();
        await page.getByLabel('What do you want done?').fill('Fix the flaky login redirect');
        await page.getByRole('button', { name: 'Write it myself' }).click();
        await page.getByRole('textbox', { name: 'Title' }).fill('Fix the flaky login redirect');
      });

      await step('The review step offers Start another beside Close and the create buttons', async () => {
        await page.getByRole('button', { name: 'Start another' }).waitFor();
        await page.getByRole('button', { name: 'Save for later' }).waitFor();
      });

      await step('Pressing Start another clears the draft and returns to a blank Ask step', async () => {
        await page.getByRole('button', { name: 'Start another' }).click();
        // Still the New Task dialog, on Ask, with nothing carried over from what was
        // just typed - the same end state as closing and pressing New task again.
        await page.getByLabel('What do you want done?').waitFor();
        const value = await page.getByLabel('What do you want done?').inputValue();
        if (value !== '') throw new Error(`expected a blank Ask step after Start another, got: ${value}`);
      });

      await step('The dialog stayed open the whole time - no round trip through Close', async () => {
        await page.getByRole('button', { name: 'Generate with AI' }).waitFor();
      });

      // Nothing was ever created or handed to an agent, so Cancel here leaves no
      // orphaned draft behind for the next flow to trip over.
      await step('Cancel leaves the board clean', async () => {
        await page.getByRole('button', { name: 'Cancel' }).click();
        await page.getByRole('button', { name: 'New task' }).waitFor();
      });
    },
  );
