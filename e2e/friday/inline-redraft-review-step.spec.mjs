export default async ({ flow }) =>
  flow('Redraft with feedback rewrites an AI-drafted ticket from the review step', async ({ page, step }) => {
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

    await step('Ask Friday to draft a ticket from a short description', async () => {
      await page.getByRole('button', { name: 'New task' }).click();
      await page
        .getByLabel('What do you want done?')
        .fill('The login page should show a spinner while it checks the session.');
      await page.getByRole('button', { name: 'Generate with AI' }).click();
    });

    await step('Friday writes the draft', async () => {
      // A real Claude turn; give it real time to come back.
      await page.getByText('Friday drafted this from your words.').waitFor({ timeout: 120_000 });
    });

    await step('The drafted review shows the redraft input and button', async () => {
      await page.getByLabel('What should be different').waitFor();
      const redraft = page.getByRole('button', { name: 'Redraft' });
      await redraft.waitFor();
      if (!(await redraft.isDisabled())) throw new Error('expected Redraft to start disabled with no feedback typed');
    });

    await step('Typing feedback enables Redraft', async () => {
      await page.getByLabel('What should be different').fill('Also add a Cancel button next to the spinner.');
      const redraft = page.getByRole('button', { name: 'Redraft' });
      if (await redraft.isDisabled()) throw new Error('expected Redraft to enable once feedback is typed');
    });

    await step('Redraft sends the feedback back to Friday and returns to Drafting', async () => {
      await page.getByRole('button', { name: 'Redraft' }).click();
      await page.getByText('Friday is writing your ticket').waitFor();
    });

    await step('The redrafted ticket weaves the feedback in', async () => {
      // A real Claude turn; give it real time to come back.
      await page.getByText('Friday drafted this from your words.').waitFor({ timeout: 120_000 });
      // The description opens as a rendered document, not the editor, so open the
      // editor to read the underlying markdown.
      await page.getByRole('button', { name: 'Edit' }).click();
      const text = await page.locator('textarea#new-task-description').inputValue();
      if (!text.toLowerCase().includes('cancel'))
        throw new Error(`expected the redraft feedback to be woven into the new draft, got: ${text}`);
    });

    await step('The redraft input clears after a successful submit', async () => {
      const value = await page.getByLabel('What should be different').inputValue();
      if (value !== '') throw new Error(`expected the redraft input to clear after submitting, got: ${value}`);
    });

    // An AI draft left "ready" and unconsumed reopens this dialog next time anyone
    // loads the board, blocking every flow that runs after this one - so finish the
    // ticket for real rather than leaving the dialog on screen.
    await step('Saving the ticket consumes the draft', async () => {
      await page.getByRole('button', { name: 'Save for later' }).click();
      await page.getByRole('button', { name: 'New task' }).waitFor();
    });
  });
