export default async ({ flow }) =>
  flow('Preview/Raw toggle on a memory file', async ({ page, step }) => {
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

    // A unique name per run: the demo project's memory persists across runs, and a
    // fixed file name would collide with one an earlier run already created.
    const fileStem = `Toggle Test ${Date.now() % 100000}`;
    const fileName = `${fileStem}.md`;

    await step('Create a new file in the project tier', async () => {
      await page.getByRole('button', { name: 'New file' }).click();
      await page.getByPlaceholder('code-style').fill(fileStem);
      await page.getByRole('button', { name: 'Create' }).click();
      await page.getByRole('group', { name: 'Memory file view mode' }).waitFor();
    });

    await step('Preview is the default and renders the heading as an element, not literal "#" text', async () => {
      await page.getByRole('heading', { name: fileStem }).waitFor();
    });

    const rawBox = page.locator('textarea.font-mono');

    await step('Raw shows the same content as editable Markdown source', async () => {
      await page.getByRole('button', { name: /^raw$/i }).click();
      await requireValueContains(rawBox, `# ${fileStem}`);
    });

    await step('Type an unsaved edit in Raw', async () => {
      await rawBox.fill(`# ${fileStem}\n\n- alpha\n- beta\n`);
      await page.getByRole('button', { name: /^Save /i }).waitFor();
    });

    await step('Preview renders the unsaved edit as a formatted list, not literal "-" text', async () => {
      await page.getByRole('button', { name: /^preview$/i }).click();
      // A real <li>, not the literal "- alpha" line the Raw textarea holds - the
      // "listitem" ARIA role doesn't take its name from content, so match on the
      // rendered list markup itself rather than an (always-empty) role name.
      await page.locator('.md-body li', { hasText: 'alpha' }).waitFor();
      await page.locator('.md-body li', { hasText: 'beta' }).waitFor();
    });

    await step('Switching back to Raw keeps the unsaved edit', async () => {
      await page.getByRole('button', { name: /^raw$/i }).click();
      await requireValueContains(rawBox, '- alpha');
      await requireValueContains(rawBox, '- beta');
    });

    await step('Saving keeps the same Save flow as before this change', async () => {
      await page.getByRole('button', { name: `Save ${fileName}` }).click();
      await page.getByText(`${fileName} saved`).waitFor();
    });
  });

async function requireValueContains(box, expected) {
  const value = await box.inputValue();
  if (!value.includes(expected)) {
    throw new Error(`expected the Raw textarea to contain ${JSON.stringify(expected)}, held: ${value}`);
  }
}
